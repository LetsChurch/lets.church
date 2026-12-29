CREATE TABLE "app_user_listmonk_subscriber" (
	"app_user_id" uuid PRIMARY KEY NOT NULL,
	"subscriber_id" integer NOT NULL,
	CONSTRAINT "app_user_listmonk_subscriber_subscriber_id_unique" UNIQUE("subscriber_id")
);
--> statement-breakpoint
ALTER TABLE "app_user_listmonk_subscriber" ADD CONSTRAINT "app_user_listmonk_subscriber_app_user_id_app_user_id_fk" FOREIGN KEY ("app_user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;