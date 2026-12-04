/**
 * Update diamond selling prices in MongoDB from the revised price Excel sheet.
 *
 * Excel (sheet "PRICES"):  G = SEQUENCE (e.g. ND1, LG7)  ->  H = NEW SELLING PRICE
 * MongoDB:                 <db>.pricing { pricingSequence, sellingPrice }
 *
 * Safe by default: runs as a DRY RUN. Nothing is written unless --apply is passed.
 *
 * Usage (from /server):
 *   npx ts-node src/scripts/updatePricesFromExcel.ts                       # dry run, default DB
 *   npx ts-node src/scripts/updatePricesFromExcel.ts --apply               # write changes
 *   npx ts-node src/scripts/updatePricesFromExcel.ts --db catalog,catalog_staging --apply
 *   npx ts-node src/scripts/updatePricesFromExcel.ts --uri mongodb://other-host/x --db catalog --apply
 *   npx ts-node src/scripts/updatePricesFromExcel.ts --file "../OTHER.xlsx"
 *
 * Flags:
 *   --file <path>   Excel file (default: ../NEW REVISED PRICES 2-08-2026.xlsx)
 *   --db a,b        Database name(s) to update (default: MONGO_DB_NAME or "catalog")
 *   --uri <uri>     Mongo URI (repeatable). Default: MONGO_URI from server/.env.
 *                   Every --db is updated on every --uri.
 *   --apply         Actually write. Without it, only reports what would change.
 *
 * Behaviour:
 *   - Rows with a blank/invalid price in Excel are skipped (existing DB price kept).
 *   - Sequences in Excel that don't exist in DB are reported, NOT inserted.
 *   - Before writing, old values are saved to server/price-backups/<timestamp>-<db>.json
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import * as XLSX from 'xlsx';

const args = process.argv.slice(2);
const getArgs = (flag: string): string[] => {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === flag && args[i + 1]) out.push(args[i + 1]);
  });
  return out;
};

const APPLY = args.includes('--apply');
const FILE = path.resolve(
  getArgs('--file')[0] || path.resolve(__dirname, '../../../NEW REVISED PRICES 2-08-2026.xlsx')
);
const URIS = getArgs('--uri').length ? getArgs('--uri') : [process.env.MONGO_URI || ''];
const DBS = (getArgs('--db')[0] || process.env.MONGO_DB_NAME || 'catalog')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

interface ExcelRow {
  sequence: string;
  price: number;
  rowNum: number;
}

function readExcel(file: string) {
  if (!fs.existsSync(file)) throw new Error(`Excel file not found: ${file}`);
  const wb = XLSX.readFile(file);
  const ws = wb.Sheets['PRICES'] || wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<any[]>(ws, { header: 1, raw: true });

  const header = (rows[0] || []).map((h) => String(h ?? '').trim().toUpperCase());
  const seqCol = header.indexOf('SEQUENCE');
  const priceCol = header.indexOf('NEW SELLING PRICE');
  if (seqCol < 0 || priceCol < 0) {
    throw new Error(`Expected columns SEQUENCE and NEW SELLING PRICE, got: ${header.join(' | ')}`);
  }

  const valid = new Map<string, ExcelRow>();
  const blank: string[] = [];
  const duplicates: string[] = [];

  for (let i = 1; i < rows.length; i++) {
    const seq = String(rows[i][seqCol] ?? '').trim();
    if (!seq) continue;
    const raw = rows[i][priceCol];
    const price = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/[₹,\s]/g, ''));
    if (raw === null || raw === '' || !Number.isFinite(price) || price <= 0) {
      blank.push(seq);
      continue;
    }
    if (valid.has(seq)) duplicates.push(seq);
    valid.set(seq, { sequence: seq, price: Math.round(price * 100) / 100, rowNum: i + 1 });
  }
  return { valid, blank, duplicates, totalRows: rows.length - 1 };
}

async function updateDb(conn: mongoose.Connection, dbName: string, excel: Map<string, ExcelRow>) {
  const coll = conn.useDb(dbName, { useCache: true }).collection('pricing');
  const docs = await coll
    .find({ pricingSequence: { $in: [...excel.keys()] } })
    .project({ pricingSequence: 1, sellingPrice: 1 })
    .toArray();

  const byseq = new Map<string, any[]>();
  docs.forEach((d: any) => byseq.set(d.pricingSequence, [...(byseq.get(d.pricingSequence) || []), d]));

  const notInDb = [...excel.keys()].filter((s) => !byseq.has(s));
  const changes: { _id: any; seq: string; oldPrice: any; newPrice: number }[] = [];
  let unchanged = 0;

  for (const [seq, row] of excel) {
    for (const d of byseq.get(seq) || []) {
      if (Number(d.sellingPrice) === row.price) unchanged++;
      else changes.push({ _id: d._id, seq, oldPrice: d.sellingPrice, newPrice: row.price });
    }
  }

  console.log(`\n--- DB "${dbName}" ---`);
  console.log(`pricing docs matched : ${docs.length}`);
  console.log(`would change         : ${changes.length}`);
  console.log(`already up to date   : ${unchanged}`);
  console.log(`in Excel, not in DB  : ${notInDb.length}${notInDb.length ? ' -> ' + notInDb.slice(0, 20).join(', ') + (notInDb.length > 20 ? ', ...' : '') : ''}`);
  console.log('sample changes:');
  changes.slice(0, 5).forEach((c) => console.log(`  ${c.seq}: ${c.oldPrice} (${typeof c.oldPrice}) -> ${c.newPrice}`));

  if (!APPLY || changes.length === 0) return;

  const backupDir = path.resolve(__dirname, '../../price-backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupDir, `${stamp}-${dbName}.json`);
  fs.writeFileSync(backupFile, JSON.stringify(changes.map(({ _id, seq, oldPrice }) => ({ _id, seq, oldPrice })), null, 2));
  console.log(`backup written: ${backupFile}`);

  const res = await coll.bulkWrite(
    changes.map((c) => ({ updateOne: { filter: { _id: c._id }, update: { $set: { sellingPrice: c.newPrice } } } })),
    { ordered: false }
  );
  console.log(`APPLIED: modified ${res.modifiedCount} of ${changes.length}`);
}

async function main() {
  console.log(APPLY ? '*** APPLY MODE: changes will be written ***' : '*** DRY RUN: no changes will be written (use --apply) ***');
  console.log(`Excel: ${FILE}`);

  const { valid, blank, duplicates, totalRows } = readExcel(FILE);
  console.log(`Rows: ${totalRows} | valid prices: ${valid.size} | blank/invalid (skipped): ${blank.length} | duplicate sequences: ${duplicates.length}`);
  if (duplicates.length) console.warn(`WARNING: duplicate sequences (last row wins): ${duplicates.join(', ')}`);

  for (const uri of URIS) {
    if (!uri) throw new Error('No Mongo URI. Set MONGO_URI in server/.env or pass --uri.');
    const conn = await mongoose.createConnection(uri).asPromise();
    console.log(`\nConnected: ${uri.replace(/\/\/[^@]*@/, '//***@')}`);
    try {
      for (const db of DBS) await updateDb(conn, db, valid);
    } finally {
      await conn.close();
    }
  }
}

main().catch((e) => {
  console.error('Error:', e);
  process.exit(1);
});
