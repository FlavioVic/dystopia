CREATE TYPE "public"."payment_reconciliation_status" AS ENUM('running', 'finished', 'abandoned');--> statement-breakpoint
CREATE TABLE "erased_orders" (
	"order_id" uuid PRIMARY KEY NOT NULL,
	"erased_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_ledger_entries" (
	"run_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"state" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"outcome_unknown" boolean DEFAULT false NOT NULL,
	"charged_at" timestamp with time zone NOT NULL,
	CONSTRAINT "payment_ledger_entries_run_id_payment_id_pk" PRIMARY KEY("run_id","payment_id")
);
--> statement-breakpoint
CREATE TABLE "payment_reconciliations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" "payment_reconciliation_status" DEFAULT 'running' NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"charges_checked" integer DEFAULT 0 NOT NULL,
	"orders_checked" integer DEFAULT 0 NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "payment_ledger_entries" ADD CONSTRAINT "payment_ledger_entries_run_id_payment_reconciliations_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."payment_reconciliations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_reconciliations_running_unique_idx" ON "payment_reconciliations" USING btree ("status") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "payment_reconciliations_started_at_idx" ON "payment_reconciliations" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sagas_refund_correlation_unique_idx" ON "sagas" USING btree ("correlation_id") WHERE type = 'refund';