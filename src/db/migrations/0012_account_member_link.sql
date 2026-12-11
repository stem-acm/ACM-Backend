ALTER TABLE "users" ADD COLUMN "member_id" integer;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_member_id_members_registration_number_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("registration_number") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_member_id_unique" UNIQUE("member_id");