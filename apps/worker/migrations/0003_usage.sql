-- What the deployment counts for all visitors together (src/usage.ts): AI tokens a day, new workspaces per address.
create table "usage" ("key" text not null, "period" integer not null, "amount" integer not null, primary key ("key", "period"));
