-- Partial indexes for the presence timeout sweep (`UPDATE … WHERE "active" AND
-- "lastActiveAt" <= cutoff`, every minute). Prisma 6 cannot express partial
-- indexes in schema.prisma, so they exist only here (see the comments on the
-- Session and Machine models).

-- CreateIndex
CREATE INDEX "Session_lastActiveAt_active_idx" ON "Session"("lastActiveAt") WHERE "active";

-- CreateIndex
CREATE INDEX "Machine_lastActiveAt_active_idx" ON "Machine"("lastActiveAt") WHERE "active";
