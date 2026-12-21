"""HTTP access to /api/agent/v1: configuration, timeouts, one retry, safe errors."""

import asyncio
import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import httpx

DEFAULT_BASE_URL = "https://echodeck.avianage.in"
TIMEOUT_SECONDS = 10.0
# A 429 is retried once, and only if the server asks for a wait shorter than this.
MAX_RETRY_WAIT_SECONDS = 5.0

_KEY = re.compile(r"ed_[0-9a-f]{8}_[A-Za-z0-9_-]{43}")
_ZERO_WIDTH_JOINERS = "\u200c\u200d"  # needed by Indic scripts, Persian and emoji
_MAY_HAVE_WORKED = (
    "The change may still have gone through, "
    "so check queue_list or now_playing before trying again."
)


class ConfigError(Exception):
    """The environment is missing something. The message never contains the key."""


class EchoDeckError(Exception):
    """A request failed. The message is short, safe and written for the agent."""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Config:
    base_url: str
    api_key: str = field(repr=False)

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "Config":
        api_key = env.get("ECHODECK_API_KEY", "").strip()
        if not api_key:
            raise ConfigError("ECHODECK_API_KEY is not set")
        if not _KEY.fullmatch(api_key):
            raise ConfigError("ECHODECK_API_KEY is not a complete EchoDeck key (ed_...)")

        base_url = (env.get("ECHODECK_BASE_URL", "").strip() or DEFAULT_BASE_URL).rstrip("/")
        try:
            url = urlsplit(base_url)
            is_origin = url.hostname and url.netloc and base_url == f"{url.scheme}://{url.netloc}"
            local = url.hostname in ("localhost", "127.0.0.1", "::1")
        except ValueError:
            is_origin = local = False
        # Plain http would send the key unencrypted.
        if (
            not is_origin
            or "@" in url.netloc
            or not (url.scheme == "https" or (url.scheme == "http" and local))
        ):
            raise ConfigError("ECHODECK_BASE_URL must look like https://host, with no path")
        return cls(base_url=base_url, api_key=api_key)


def is_control(char: str) -> bool:
    """Control characters, line breaks, and invisible characters that can hide text."""
    category = unicodedata.category(char)
    return category in ("Cc", "Cs", "Zl", "Zp") or (
        category == "Cf" and char not in _ZERO_WIDTH_JOINERS
    )


def clean_text(value: object, limit: int = 200) -> str:
    """Text from the API as one short printable line, with any API key removed."""
    text = _KEY.sub("[redacted]", str(value or ""))
    text = "".join(" " if is_control(c) else c for c in text)
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _retry_after(response: httpx.Response) -> int | None:
    value = response.headers.get("retry-after", "").strip()
    return int(value) if re.fullmatch(r"[0-9]{1,6}", value) else None


class EchoDeckClient:
    def __init__(self, config: Config, transport: httpx.AsyncBaseTransport | None = None):
        # Redirects stay off, so the key only ever goes to the configured host.
        self._http = httpx.AsyncClient(
            base_url=f"{config.base_url}/api/agent/v1",
            headers={"Authorization": f"Bearer {config.api_key}"},
            timeout=TIMEOUT_SECONDS,
            follow_redirects=False,
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def request(self, method: str, path: str, json: dict | None = None) -> dict[str, Any]:
        """Send one request and return its JSON object ({} for 204), or raise EchoDeckError."""
        response = await self._send(method, path, json)
        if response.status_code == 429:
            wait = _retry_after(response)
            # Safe for changes too: a rate-limited request was never carried out.
            if wait is not None and wait < MAX_RETRY_WAIT_SECONDS:
                await asyncio.sleep(wait)
                response = await self._send(method, path, json)
        return self._read(response, changes=self._changes(method, path))

    @staticmethod
    def _changes(method: str, path: str) -> bool:
        return method != "GET" and path != "/resolve"

    async def _send(self, method: str, path: str, json: dict | None) -> httpx.Response:
        try:
            # httpx applies its timeout to each phase; this caps the whole request.
            async with asyncio.timeout(TIMEOUT_SECONDS):
                return await self._http.request(method, path, json=json)
        except (TimeoutError, httpx.HTTPError) as err:
            timed_out = isinstance(err, TimeoutError | httpx.TimeoutException)
            problem = "EchoDeck took too long to answer" if timed_out else "Can't reach EchoDeck"
            never_sent = isinstance(err, httpx.ConnectError | httpx.ConnectTimeout)
            unclear = self._changes(method, path) and not never_sent
            advice = _MAY_HAVE_WORKED if unclear else "Try again later."
            raise EchoDeckError(f"{problem}. {advice}") from None

    def _read(self, response: httpx.Response, changes: bool) -> dict[str, Any]:
        status = response.status_code
        if status == 204:
            return {}
        try:
            body = response.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            body = None
        if response.is_success and body is not None:
            return body

        detail = clean_text((body or {}).get("message"))
        if status == 401:
            message = "EchoDeck rejected the API key. The operator has to fix this; don't retry."
        elif status == 403:
            message = f"EchoDeck doesn't allow this{f' ({detail})' if detail else ''}. Don't retry."
        elif status == 429:
            wait = _retry_after(response)
            when = f"in {wait} seconds" if wait is not None else "in a minute"
            message = f"Too many requests to EchoDeck. Try again {when}."
        elif status in (400, 404, 409) and detail:
            message = detail
        else:
            unclear = changes and (status >= 500 or response.is_success)
            advice = _MAY_HAVE_WORKED if unclear else "Try again later."
            message = f"EchoDeck gave an unexpected answer (HTTP {status}). {advice}"
        raise EchoDeckError(message, status)
