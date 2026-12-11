CREATE TABLE "visitor_badges" (
	"id" serial PRIMARY KEY NOT NULL,
	"label" varchar(60) NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "visitor_badges_label_unique" UNIQUE("label")
);
--> statement-breakpoint
ALTER TABLE "checkins" ALTER COLUMN "registration_number" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "activities" ADD COLUMN "accepts_visitors" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "checkins" ADD COLUMN "visitor_badge_id" integer;--> statement-breakpoint
ALTER TABLE "visitor_badges" ADD CONSTRAINT "visitor_badges_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkins" ADD CONSTRAINT "checkins_visitor_badge_id_visitor_badges_id_fk" FOREIGN KEY ("visitor_badge_id") REFERENCES "public"."visitor_badges"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkins_visitor_badge_id_check_in_time_idx" ON "checkins" USING btree ("visitor_badge_id","check_in_time");--> statement-breakpoint
ALTER TABLE "checkins" ADD CONSTRAINT "checkins_member_or_visitor_badge" CHECK (("checkins"."registration_number" is null) <> ("checkins"."visitor_badge_id" is null));