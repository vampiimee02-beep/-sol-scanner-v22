const express = require("express");
const path = require("path");
const app = express();
const PORT = process.env.PORT || 3000;
const BASE = "https://api-mainnet.magiceden.dev/v2";
const cache = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function me(pathname, ttl = 15000) {
  const key = pathname;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  const headers = { accept: "application/json" };
  if (process.env.MAGIC_EDEN_API_KEY) headers.Authorization = "Bearer " + process.env.MAGIC_EDEN_API_KEY;
  const res = await fetch(BASE + pathname, { headers, signal: AbortSignal.timeout(12000) });
  const raw = await res.text();
  if (!res.ok) {
    const detail = raw.slice(0, 1200).replace(/\\s+/g, " ").trim();
    console.error("Magic Eden API error", res.status, pathname, detail);
    throw new Error("Magic Eden API " + res.status + " for " + pathname + (detail ? " — " + detail : ""));
  }
  let data;
  try { data = JSON.parse(raw); } catch (_) { throw new Error("Magic Eden returned non-JSON data for " + pathname); }
  cache.set(key, { at: Date.now(), data });
  return data;
}

async function solanaRpc(method, params) {
  const endpoint = process.env.SOLANA_RPC_URL || "https://api.mainnet.solana.com";
  const res = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "sol-scanner-v2", method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error("Solana RPC " + (body.error?.message || res.statusText || res.status));
  return body.result;
}

const asArray = x => Array.isArray(x) ? x : (x && (x.collections || x.results || x.data)) || [];
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (_,res) => res.json({
  ok:true, sources:["Magic Eden", "Public Solana JSON-RPC"],
  rpcEndpoint:process.env.SOLANA_RPC_URL ? "custom" : "Solana public mainnet",
  dasConfigured:false,
  mode:"Magic Eden sales + public Solana chain transaction lookup; DAS disabled until a DAS provider is available"
}));

app.get("/api/collections", async (req,res) => {
  try {
    const offset = Math.max(0, Number(req.query.offset)||0);
    const requestedLimit = Math.min(500, Math.max(20, Number(req.query.limit)||100));
    const limit = Math.max(20, Math.floor(requestedLimit/20)*20);
    const alignedOffset = Math.floor(offset/limit)*limit;
    const data = await me("/collections?offset="+alignedOffset+"&limit="+limit, 60000);
    res.json({ items: asArray(data), offset: alignedOffset, limit });
  } catch(e) { res.status(502).json({error:e.message}); }
});

app.get("/api/new-collections", async (req,res) => {
  try {
    const offset = Math.max(0, Number(req.query.offset)||0);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit)||100));
    const data = await me("/launchpad/collections?offset="+offset+"&limit="+limit, 30000);
    res.json({ items: asArray(data).filter(x => !x.chainId || x.chainId === "solana") });
  } catch(e) { res.status(502).json({error:e.message}); }
});

// DAS is deliberately disabled: standard public Solana RPC does not implement DAS methods.
app.get("/api/asset/:mint", async (_req,res) => {
  res.status(501).json({error:"DAS provider unavailable. Use Magic Eden mint metadata for now."});
});

// Standard Solana RPC transaction lookup. It does not invent or estimate sale prices.
app.get("/api/chain/tx/:signature", async (req,res) => {
  try {
    const transaction = await solanaRpc("getTransaction", [req.params.signature, {
      encoding:"jsonParsed", commitment:"confirmed", maxSupportedTransactionVersion:0
    }]);
    if (!transaction) return res.status(404).json({error:"Transaction not found on Solana RPC"});
    res.json({ transaction, source:process.env.SOLANA_RPC_URL ? "Configured Solana RPC" : "Solana public mainnet RPC" });
  } catch(e) { res.status(502).json({error:e.message}); }
});

app.get("/api/mint/:mint", async (req,res) => {
  try {
    const mint = encodeURIComponent(req.params.mint);
    const [token, activities] = await Promise.all([
      me("/tokens/"+mint, 20000),
      me("/tokens/"+mint+"/activities?offset=0&limit=20", 15000)
    ]);
    res.json({ token, activities: asArray(activities), asset:null, assetSource:null, dasAvailable:false });
  } catch(e) { res.status(502).json({error:e.message}); }
});

app.get("/api/sales", async (req,res) => {
  const startedAt = Date.now();
  try {
    const offset = Math.max(0, Number(req.query.offset)||0);
    const requestedLimit = Math.min(500, Math.max(20, Number(req.query.limit)||20));
    const limit = Math.max(20, Math.floor(requestedLimit/20)*20);
    const alignedOffset = Math.floor(offset/limit)*limit;
    const collections = asArray(await me("/collections?offset="+alignedOffset+"&limit="+limit, 60000));
    const results = [];
    const failures = [];
    let nextIndex = 0;
    let succeeded = 0;
    // Small bounded pool avoids the old 20-request serial scan while limiting API pressure.
    async function worker() {
      while (true) {
        const index = nextIndex++;
        if (index >= collections.length) return;
        const c = collections[index];
        if (!c || !c.symbol) {
          failures.push({ collection: c?.name || "Unknown collection", error: "Missing collection symbol" });
          continue;
        }
        try {
          const acts = asArray(await me("/collections/"+encodeURIComponent(c.symbol)+"/activities?offset=0&limit=20", 12000));
          succeeded++;
          for (const a of acts) {
            const type = String(a.type || "").toLowerCase();
            const price = Number(a.price);
            if (!/buy|sale|acceptbid/.test(type) || !Number.isFinite(price) || price <= 0 || !a.signature) continue;
            results.push({ ...a, collectionSymbol:c.symbol, collectionName:c.name || a.collection || c.symbol, collectionImage:c.image || null });
          }
        } catch (e) {
          failures.push({ collection: c.name || c.symbol, error: e.message });
          console.error("Collection activity scan failed", c.symbol, e.message);
        }
        await sleep(180);
      }
    }
    await Promise.all(Array.from({length: Math.min(3, collections.length)}, () => worker()));
    results.sort((a,b) => Number(b.blockTime||0)-Number(a.blockTime||0));
    const seen = new Set();
    const unique = results.filter(x => {
      const k=x.signature+":"+x.tokenMint;
      if(seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const checkedCollections = succeeded + failures.length;
    const scanStatus = failures.length === 0 ? "complete" : (succeeded > 0 ? "partial" : "failed");
    res.json({
      items: unique,
      scannedCollections: succeeded,
      checkedCollections,
      totalCollections: collections.length,
      failedCollections: failures.length,
      failureSamples: failures.slice(0,5),
      scanStatus,
      scanDurationMs: Date.now()-startedAt,
      offset: alignedOffset,
      limit,
      source:"Magic Eden collection activities",
      note:"This scan checks only the requested collection page. Failed collection requests are reported; no prices are estimated. Public Solana RPC is separate and DAS is unavailable."
    });
  } catch(e) {
    console.error("Sales scan failed", e.message);
    res.status(502).json({error:e.message, scanDurationMs:Date.now()-startedAt});
  }
});

app.listen(PORT, () => console.log("SOL SCANNER V2 listening on "+PORT));
