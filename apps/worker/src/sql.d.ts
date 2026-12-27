/** migrations/*.sql, bundled as text by Alchemy, and by Bun's text loader for the container. */
declare module "*.sql" {
  const sql: string;
  export default sql;
}
