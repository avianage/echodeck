-- AlterTable
ALTER TABLE "CurrentStream" ADD COLUMN     "stateVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "AgentAuditLog" (
    "id" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "streamId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentAuditLog_userId_createdAt_idx" ON "AgentAuditLog"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "AgentAuditLog_keyId_createdAt_idx" ON "AgentAuditLog"("keyId", "createdAt");

