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
  const res = await fetch(BASE + pathname, { headers, signal: AbortSignal.timeout(15000) });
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

async function quicknode(method, params) {
  const endpoint = process.env.QUICKNODE_RPC_URL;
  if (!endpoint) throw new Error("QuickNode endpoint not configured");
  const headers = { "content-type": "application/json" };
  if (process.env.QUICKNODE_RPC_TOKEN) headers["x-token"] = process.env.QUICKNODE_RPC_TOKEN;
  const res = await fetch(endpoint, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: "sol-scanner-v2", method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error("QuickNode " + (body.error?.message || res.statusText || res.status));
  return body.result;
}

const asArray = x => Array.isArray(x) ? x : (x && (x.collections || x.results || x.data)) || [];
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (_,res) => res.json({
  ok:true, sources:["Magic Eden", "Solana JSON-RPC", "QuickNode DAS"],
  quickNodeConfigured:!!process.env.QUICKNODE_RPC_URL,
  dasConfigured:!!process.env.QUICKNODE_RPC_URL,
  mode:"Magic Eden sales + QuickNode chain verification and DAS asset metadata"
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

// QuickNode DAS supplies normalized NFT metadata, ownership and compression data.
app.get("/api/asset/:mint", async (req,res) => {
  try {
    const asset = await quicknode("getAsset", { id: req.params.mint, displayOptions: { showFungible: false } });
    res.json({ asset, source:"QuickNode DAS" });
  } catch(e) { res.status(502).json({error:e.message}); }
});

// Standard Solana RPC transaction lookup. This returns chain transaction metadata;
// it does not invent or estimate a marketplace sale price.
app.get("/api/chain/tx/:signature", async (req,res) => {
  try {
    const transaction = await quicknode("getTransaction", [req.params.signature, {
      encoding:"jsonParsed", commitment:"confirmed", maxSupportedTransactionVersion:0
    }]);
    if (!transaction) return res.status(404).json({error:"Transaction not found on Solana RPC"});
    res.json({ transaction, source:"QuickNode Solana RPC" });
  } catch(e) { res.status(502).json({error:e.message}); }
});

app.get("/api/mint/:mint", async (req,res) => {
  try {
    const mint = encodeURIComponent(req.params.mint);
    const [token, activities] = await Promise.all([
      me("/tokens/"+mint, 20000),
      me("/tokens/"+mint+"/activities?offset=0&limit=20", 15000)
    ]);
    let asset = null, dasError = null;
    if (process.env.QUICKNODE_RPC_URL) {
      try { asset = await quicknode("getAsset", { id:req.params.mint, displayOptions:{ showFungible:false } }); }
      catch(e) { dasError = e.message; }
    }
    res.json({ token, activities: asArray(activities), asset, assetSource:asset?"QuickNode DAS":null, dasError });
  } catch(e) { res.status(502).json({error:e.message}); }
});

app.get("/api/sales", async (req,res) => {
  try {
    const offset = Math.max(0, Number(req.query.offset)||0);
    const requestedLimit = Math.min(500, Math.max(20, Number(req.query.limit)||20));
    const limit = Math.max(20, Math.floor(requestedLimit/20)*20);
    const alignedOffset = Math.floor(offset/limit)*limit;
    const collections = asArray(await me("/collections?offset="+alignedOffset+"&limit="+limit, 60000));
    const results = [];
    // Magic Eden remains the authoritative source for marketplace sale type and price.
    for (const c of collections) {
      if (!c.symbol) continue;
      try {
        const acts = asArray(await me("/collections/"+encodeURIComponent(c.symbol)+"/activities?offset=0&limit=20", 12000));
        for (const a of acts) {
          const type = String(a.type || "").toLowerCase();
          const price = Number(a.price);
          if (!/buy|sale|acceptbid/.test(type) || !Number.isFinite(price) || price <= 0 || !a.signature) continue;
          results.push({ ...a, collectionSymbol:c.symbol, collectionName:c.name || a.collection || c.symbol, collectionImage:c.image || null });
        }
      } catch (_) {}
      await sleep(550);
    }
    results.sort((a,b) => Number(b.blockTime||0)-Number(a.blockTime||0));
    const seen = new Set();
    const unique = results.filter(x => { const k=x.signature+":"+x.tokenMint; if(seen.has(k)) return false; seen.add(k); return true; });
    res.json({ items: unique, scannedCollections: collections.length, offset: alignedOffset, limit, source:"Magic Eden collection activities", note:"Collection-wise scan; coverage depends on the collection page and API rate limits. QuickNode is used separately for chain transaction and DAS asset lookups." });
  } catch(e) { res.status(502).json({error:e.message}); }
});

app.listen(PORT, () => console.log("SOL SCANNER V2 listening on "+PORT));
