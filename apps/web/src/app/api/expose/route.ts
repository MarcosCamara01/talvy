import { z } from "zod";
import { columnNameSchema } from "../../../demo/columns";
import { sqlFor } from "../../../demo/runtime";

const columnsSchema = z.array(columnNameSchema).min(1).refine((names) => new Set(names).size === names.length);

export async function GET(req: Request): Promise<Response> {
  const columns = columnsSchema.safeParse(new URL(req.url).searchParams.getAll("column"));
  if (!columns.success) return Response.json({ error: "Pass one or more known columns, each once." }, { status: 400 });
  return Response.json({ sql: await sqlFor(columns.data) }, { headers: { "cache-control": "public, max-age=3600, s-maxage=86400" } });
}
