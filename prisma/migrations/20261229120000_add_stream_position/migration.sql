-- DropIndex
DROP INDEX "Stream_userId_played_idx";

-- AlterTable
ALTER TABLE "Stream" ADD COLUMN     "position" INTEGER;

-- CreateIndex
CREATE INDEX "Stream_userId_played_position_idx" ON "Stream"("userId", "played", "position");
