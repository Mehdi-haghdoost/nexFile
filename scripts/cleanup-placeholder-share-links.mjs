import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import nextEnv from "@next/env";

// Link settings of an item that has never had a public link, as the File and Folder models define them
export const DEFAULT_SHARE_LINK = {
  url: null,
  accessLevel: "anyone",
  isExpirationEnabled: false,
  expirationDate: null,
  isPasswordEnabled: false,
  password: null,
  disableDownloads: false,
  createdAt: null,
  updatedAt: null,
};

// Each way stored link settings can differ from the defaults, named for the report
export const PLACEHOLDER_SIGNS = {
  updatedAt: { "shareLink.updatedAt": { $ne: null } },
  createdAt: { "shareLink.createdAt": { $ne: null } },
  accessLevel: { "shareLink.accessLevel": { $nin: [null, "anyone"] } },
  isExpirationEnabled: { "shareLink.isExpirationEnabled": true },
  expirationDate: { "shareLink.expirationDate": { $ne: null } },
  isPasswordEnabled: { "shareLink.isPasswordEnabled": true },
  password: { "shareLink.password": { $nin: [null, ""] } },
  disableDownloads: { "shareLink.disableDownloads": true },
};

// No public link has ever been created, so settings without a url are placeholders; a real link is never matched
export const placeholderFilter = () => ({
  $and: [{ "shareLink.url": { $in: [null, ""] } }, { $or: Object.values(PLACEHOLDER_SIGNS) }],
});

export const realLinkFilter = () => ({ "shareLink.url": { $nin: [null, ""] } });

// The admin console's link-policy warning counts these, so the report shows how many it sees
const adminCountedFilter = () => ({ $and: [placeholderFilter(), { isDeleted: false, "shareLink.updatedAt": { $ne: null } }] });

const SAMPLE_LIMIT = 50;
const COLLECTIONS = ["files", "folders"];
const LINK_DATE_FIELDS = ["expirationDate", "createdAt", "updatedAt"];

// Which placeholder signs one record shows, without printing any value
const signsOf = (shareLink = {}) =>
  Object.keys(PLACEHOLDER_SIGNS).filter((key) => {
    const value = shareLink?.[key];
    if (key === "accessLevel") return value != null && value !== "anyone";
    if (key === "password") return value != null && value !== "";
    if (typeof DEFAULT_SHARE_LINK[key] === "boolean") return value === true;
    return value != null;
  });

// Counts and lists the placeholders in every collection; nothing is written
export const inspect = async (collections) => {
  const report = {};

  for (const name of COLLECTIONS) {
    const collection = collections[name];

    const docs = await collection
      .find(placeholderFilter(), { projection: { name: 1, owner: 1, isDeleted: 1, shareLink: 1 } })
      .toArray();

    const bySign = Object.fromEntries(Object.keys(PLACEHOLDER_SIGNS).map((key) => [key, 0]));
    for (const doc of docs) for (const key of signsOf(doc.shareLink)) bySign[key] += 1;

    report[name] = {
      docs,
      count: docs.length,
      inTrash: docs.filter((doc) => doc.isDeleted === true).length,
      owners: new Set(docs.map((doc) => String(doc.owner))).size,
      adminCounted: await collection.countDocuments(adminCountedFilter()),
      realLinks: await collection.countDocuments(realLinkFilter()),
      bySign,
    };
  }

  report.total = COLLECTIONS.reduce((sum, name) => sum + report[name].count, 0);
  report.realLinks = COLLECTIONS.reduce((sum, name) => sum + report[name].realLinks, 0);

  return report;
};

export const formatReport = (report) => {
  const lines = ["Placeholder public-link settings (Phase 5C)", ""];

  for (const name of COLLECTIONS) {
    const part = report[name];
    lines.push(`${name}: ${part.count} placeholder(s), ${part.inTrash} of them in the trash, from ${part.owners} owner(s)`);
    lines.push(`  counted by the admin link-policy warning: ${part.adminCounted}`);
    lines.push(`  real public links (never touched): ${part.realLinks}`);

    const signs = Object.entries(part.bySign).filter(([, count]) => count > 0);
    lines.push(`  fields set: ${signs.length ? signs.map(([key, count]) => `${key} ${count}`).join(", ") : "none"}`);

    for (const doc of part.docs.slice(0, SAMPLE_LIMIT)) {
      const trash = doc.isDeleted === true ? " [trash]" : "";
      lines.push(`  - ${doc._id} "${doc.name ?? ""}" owner ${doc.owner}${trash}: ${signsOf(doc.shareLink).join(", ")}`);
    }
    if (part.docs.length > SAMPLE_LIMIT) lines.push(`  ... and ${part.docs.length - SAMPLE_LIMIT} more`);
    lines.push("");
  }

  lines.push(`Total placeholders: ${report.total}`);
  lines.push(`Total real public links: ${report.realLinks}`);

  return lines.join("\n");
};

// Resets exactly the placeholders the dry run reported, after saving their old settings to a new backup file
export const apply = async (collections, { expect, backupPath, writeFile = fs.writeFile }) => {
  if (!Number.isInteger(expect) || expect < 0) throw new Error("Pass --expect=<Total placeholders from the dry run>.");
  if (!backupPath) throw new Error("Pass --backup=<path of a new backup file>.");

  const before = await inspect(collections);
  if (before.total !== expect) {
    throw new Error(`Found ${before.total} placeholder(s) but expected ${expect}. Nothing was changed; run the dry run again.`);
  }
  if (expect === 0) return { before, results: {}, after: before };

  const backup = COLLECTIONS.flatMap((name) =>
    before[name].docs.map((doc) => ({ collection: name, id: String(doc._id), shareLink: doc.shareLink }))
  );
  // Never overwrites an existing file, so an earlier backup cannot be lost
  await writeFile(backupPath, JSON.stringify(backup, null, 2), { flag: "wx" });

  const results = {};
  for (const name of COLLECTIONS) {
    const ids = before[name].docs.map((doc) => doc._id);
    if (ids.length === 0) {
      results[name] = { matchedCount: 0, modifiedCount: 0 };
      continue;
    }

    // The placeholder filter is checked again, so a record that gained a real link since is left alone
    const result = await collections[name].updateMany(
      { $and: [{ _id: { $in: ids } }, placeholderFilter()] },
      { $set: { shareLink: { ...DEFAULT_SHARE_LINK } } }
    );
    results[name] = { matchedCount: result.matchedCount, modifiedCount: result.modifiedCount };
  }

  const after = await inspect(collections);
  return { before, results, after };
};

// Puts the backed-up settings back, only on records that still have no real link
export const restore = async (collections, { backupPath, readFile = fs.readFile, toId }) => {
  const entries = JSON.parse(await readFile(backupPath, "utf8"));
  const results = {};

  for (const name of COLLECTIONS) {
    let restored = 0;

    for (const entry of entries.filter((item) => item.collection === name)) {
      const shareLink = { ...entry.shareLink };
      for (const key of LINK_DATE_FIELDS) if (shareLink[key]) shareLink[key] = new Date(shareLink[key]);

      const result = await collections[name].updateMany(
        { _id: toId(entry.id), "shareLink.url": { $in: [null, ""] } },
        { $set: { shareLink } }
      );
      restored += result.modifiedCount;
    }

    results[name] = restored;
  }

  return results;
};

const readArgs = (argv) => {
  const value = (name) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const expect = value("expect");

  return {
    isApply: argv.includes("--apply"),
    restorePath: value("restore"),
    expect: expect == null ? undefined : Number(expect),
    backupPath: value("backup"),
  };
};

const main = async () => {
  nextEnv.loadEnvConfig(process.cwd());
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
  if (!uri) throw new Error("MongoDB connection string not found. Run this from the project folder with .env.local present.");

  const args = readArgs(process.argv.slice(2));

  await mongoose.connect(uri);
  try {
    const db = mongoose.connection.db;
    const collections = Object.fromEntries(COLLECTIONS.map((name) => [name, db.collection(name)]));

    if (args.restorePath) {
      const results = await restore(collections, { backupPath: args.restorePath, toId: (id) => new mongoose.Types.ObjectId(id) });
      console.log(`Restored: files ${results.files}, folders ${results.folders}`);
      return;
    }

    if (!args.isApply) {
      const report = await inspect(collections);
      console.log(formatReport(report));
      console.log("");
      console.log("Dry run only: nothing was changed.");
      if (report.total > 0) {
        console.log(`To reset exactly these ${report.total}: node scripts/cleanup-placeholder-share-links.mjs --apply --expect=${report.total} --backup="<new backup file>"`);
      }
      return;
    }

    const { results, after } = await apply(collections, { expect: args.expect, backupPath: args.backupPath });
    for (const name of COLLECTIONS) {
      const result = results[name] || { matchedCount: 0, modifiedCount: 0 };
      console.log(`${name}: matched ${result.matchedCount}, reset ${result.modifiedCount}`);
    }
    console.log(`Backup written to ${args.backupPath}`);
    console.log(`Placeholders left: ${after.total}; real public links: ${after.realLinks}`);
    if (after.total > 0) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

// Runs only when started from the command line, so the functions above can be tested on their own
const startedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isStarted = startedPath.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isStarted) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}