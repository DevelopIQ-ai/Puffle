// Create the databases the app connects to if they are missing, so a
// self-hosted stack comes up against an already-initialized postgres volume too
// (an init script in docker-entrypoint-initdb.d only runs for a brand new data
// directory). Tables are created lazily by @puffle/memory, so this only makes the
// databases exist. Tenant databases are not created here: a tenant gets its own
// when it signs up.
import pg from "pg";

const targets = [
  { label: "app", url: process.env.MEMORY_POSTGRES_URL ?? process.env.POSTGRES_URL ?? process.env.DATABASE_URL },
  { label: "control plane", url: process.env.CONTROL_PLANE_POSTGRES_URL }
];

for (const { label, url } of targets) {
  if (!url) {
    console.log(`[ensure-app-database] no ${label} postgres url set, skipping`);
    continue;
  }

  const target = new URL(url);
  const database = decodeURIComponent(target.pathname.replace(/^\//, ""));
  if (!database) {
    console.error(`[ensure-app-database] the ${label} connection string has no database name`);
    process.exit(1);
  }

  const maintenance = new URL(target);
  maintenance.pathname = "/postgres";

  const client = new pg.Client({ connectionString: maintenance.toString() });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (rows.length) {
      console.log(`[ensure-app-database] ${database} already exists`);
    } else {
      // CREATE DATABASE takes no parameters, and the name comes from our own
      // connection string rather than any request.
      await client.query(`CREATE DATABASE "${database.replaceAll('"', '""')}"`);
      console.log(`[ensure-app-database] created ${database}`);
    }
  } finally {
    await client.end();
  }
}
