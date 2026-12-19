import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth/guard";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

type Context = { params: Promise<{ id: string }> };
const schema = z.object({
  deviceId: z.string().min(1).max(256),
  network: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/),
  address: z.string().max(45),
}).strict();
const selection = schema.pick({ deviceId: true, network: true }).extend({
  family: z.enum(["4", "6"]),
  addressId: z.string().uuid().optional(),
}).strict();
const missing = () => NextResponse.json({ error: "Not found" }, { status: 404 });
const invalid = () => NextResponse.json({ error: "Invalid inventory address" }, { status: 400 });

function owner(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized || auth.role !== "Owner") return;
  if (auth.user) return "user:" + auth.user.id;
  if (auth.serviceId) return "service:" + auth.serviceId;
}

// Inventory annotations only. These never populate device targets or authorize network access.
export async function GET(request: NextRequest, context: Context) {
  const { id } = await context.params;
  if (!owner(request)) return missing();
  const query = request.nextUrl.searchParams;
  const args = Object.fromEntries(query);
  if (Object.keys(args).length !== query.size) return invalid();
  const selected = query.size ? selection.safeParse(args) : undefined;
  if (selected && !selected.success) return invalid();
  const filter = selected?.data;
  const sql = `
    SELECT a.id,a.deviceId,a.network,a.family,a.address,a.createdAt
    FROM site_inventory_addresses a JOIN devices d ON a.siteId=d.siteId AND a.deviceId=d.id
    JOIN sites s ON s.id=a.siteId WHERE a.siteId=?`;
  const addresses = filter
    ? getDb().prepare(sql + ` AND a.deviceId=? AND a.network=? AND a.family=?
        AND (? IS NULL OR a.id=?) LIMIT 2`)
      .all(id, filter.deviceId, filter.network, Number(filter.family), filter.addressId ?? null, filter.addressId ?? null)
    : getDb().prepare(sql + " ORDER BY a.network,a.deviceId,a.address").all(id);
  if (filter && !addresses.length) return missing();
  if (filter && addresses.length > 1) {
    return NextResponse.json({ error: "Select an addressId" }, { status: 409 });
  }
  return NextResponse.json({ addresses }, { headers: { "Cache-Control": "private, no-store" } });
}

async function mutate(request: NextRequest, context: Context, remove: boolean) {
  const { id: siteId } = await context.params;
  const actor = owner(request);
  if (!actor) return missing();
  const body = await request.json().catch(() => null);
  if (owner(request) !== actor) return missing();
  const db = getDb();
  const result = () => {
    if (remove) {
      const parsed = z.object({ id: z.string().uuid() }).strict().safeParse(body);
      if (!parsed.success) return invalid();
      const row = db.prepare("DELETE FROM site_inventory_addresses WHERE siteId=? AND id=? RETURNING id,deviceId")
        .get(siteId, parsed.data.id) as { id: string; deviceId: string } | undefined;
      return row ?? missing();
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) return invalid();
    const { address: raw, network, deviceId } = parsed.data;
    const family = isIP(raw);
    if (!family || raw.includes("%")) return invalid();
    const address = family === 6 ? new URL("http://[" + raw + "]/").hostname.slice(1, -1) : raw;
    if (address.startsWith("::ffff:") || address === "::" || address === "0.0.0.0") return invalid();
    if (!db.prepare("SELECT 1 FROM devices d JOIN sites s ON s.id=d.siteId WHERE d.siteId=? AND d.id=?")
      .get(siteId, deviceId)) return missing();
    const id = randomUUID();
    const row = db.prepare(`
      INSERT INTO site_inventory_addresses(id,siteId,deviceId,network,family,address,createdAt)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(siteId,network,address) DO NOTHING
    `).run(id, siteId, deviceId, network, family, address, new Date().toISOString());
    if (!row.changes) return NextResponse.json({ error: "Address already assigned" }, { status: 409 });
    return { id, deviceId };
  };
  // Keep the state transaction open until synchronous audit persistence succeeds.
  const change = db.transaction(() => {
    const row = result();
    if (row instanceof Response) return row;
    stateStore.recordInventoryChange(actor, siteId, row.deviceId, row.id, remove);
    return NextResponse.json(row, { status: remove ? 200 : 201 });
  });
  return change.immediate();
}

export const POST = (request: NextRequest, context: Context) => mutate(request, context, false);
export const DELETE = (request: NextRequest, context: Context) => mutate(request, context, true);
