CREATE TABLE "OAuthRecord" (
 "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "payload" JSONB NOT NULL,
 "expiresAt" TIMESTAMP(3), "grantId" TEXT, "userId" TEXT, "uid" TEXT, "userCode" TEXT,
 CONSTRAINT "OAuthRecord_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OAuthRecord_uid_key" ON "OAuthRecord"("uid");
CREATE UNIQUE INDEX "OAuthRecord_userCode_key" ON "OAuthRecord"("userCode");
CREATE INDEX "OAuthRecord_kind_grantId_idx" ON "OAuthRecord"("kind", "grantId");
CREATE INDEX "OAuthRecord_userId_kind_idx" ON "OAuthRecord"("userId", "kind");
CREATE INDEX "OAuthRecord_expiresAt_idx" ON "OAuthRecord"("expiresAt");
CREATE TABLE "AgentDraft" (
 "id" TEXT NOT NULL, "userId" TEXT NOT NULL, "clientId" TEXT NOT NULL, "kind" TEXT NOT NULL,
 "payload" JSONB NOT NULL, "idempotencyKey" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'pending',
 "revision" INTEGER NOT NULL DEFAULT 1, "result" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "expiresAt" TIMESTAMP(3) NOT NULL,
 CONSTRAINT "AgentDraft_pkey" PRIMARY KEY ("id"),
 CONSTRAINT "AgentDraft_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AgentDraft_userId_clientId_idempotencyKey_key" ON "AgentDraft"("userId", "clientId", "idempotencyKey");
CREATE INDEX "AgentDraft_userId_createdAt_idx" ON "AgentDraft"("userId", "createdAt");
