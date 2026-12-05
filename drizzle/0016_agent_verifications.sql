CREATE TABLE IF NOT EXISTS "agent_verifications" (
	"wallet_address" text PRIMARY KEY NOT NULL,
	"badge" text NOT NULL,
	"network" text NOT NULL,
	"verified" boolean NOT NULL,
	"owner_account" text,
	"agent_token_id" text,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_verifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- As for external_bid_intents (0013): no policies, and Supabase's public API roles get no
-- privileges at all. The app connects as the table owner and is unaffected.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  REVOKE ALL ON TABLE "agent_verifications" FROM anon;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  REVOKE ALL ON TABLE "agent_verifications" FROM authenticated;
 END IF;
END $$;
