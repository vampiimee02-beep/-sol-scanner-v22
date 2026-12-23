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
    const detail = raw.slice(0, 1200).replace(/\s+/g, " ").trim();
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

const discoveredCollections = new Map();
let discoverySequence = 0;
async function refreshDiscoveredCollections() {
  try {
    const rows = asArray(await me("/collections?offset=0&limit=500", 0));
    const now = new Date().toISOString();
    for (const c of rows) {
      if (!c || !c.symbol || c.isFlagged === true || Number(c.listedCount || 0) < 1) continue;
      const previous = discoveredCollections.get(c.symbol);
      discoveredCollections.set(c.symbol, {
        ...c,
        firstSeenAt: previous ? previous.firstSeenAt : now,
        firstSeenOrder: previous ? previous.firstSeenOrder : ++discoverySequence
      });
    }
    while (discoveredCollections.size > 2000) {
      const oldest = [...discoveredCollections.entries()].sort((a,b)=>a[1].firstSeenOrder-b[1].firstSeenOrder)[0];
      if (oldest) discoveredCollections.delete(oldest[0]); else break;
    }
    console.log("Magic Eden directory discovery refreshed", {directoryRows:rows.length, tradeableTracked:discoveredCollections.size});
  } catch(e) { console.error("Directory discovery refresh failed", e.message); }
}
app.get("/api/new-collections", (_req,res) => {
  const items = [...discoveredCollections.values()].sort((a,b)=>b.firstSeenOrder-a.firstSeenOrder);
  res.json({items, count:items.length, source:"Magic Eden collection directory", filter:"not flagged; at least one active listing", sort:"first detected newest first"});
});
refreshDiscoveredCollections();
setInterval(refreshDiscoveredCollections, 60000);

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

const globalSales = new Map();
const globalScan = {
  checked:0, succeeded:0, failed:0, batches:0,
  hotOffset:0, backgroundOffset:500, hotChecked:0, backgroundChecked:0,
  lastBatchAt:null, lastError:null
};
async function scanSalesLane(lane) {
  if (globalScan[lane+"Running"]) return;
  globalScan[lane+"Running"] = true;
  try {
    const offset = lane === "hot" ? globalScan.hotOffset : globalScan.backgroundOffset;
    const collections = asArray(await me("/collections?offset="+offset+"&limit=100",0));
    if (!collections.length) {
      if (lane === "hot") globalScan.hotOffset = 0;
      else globalScan.backgroundOffset = 500;
      return;
    }
    for (const c of collections) {
      if (!c || !c.symbol) { globalScan.failed++; globalScan.checked++; continue; }
      try {
        const acts = asArray(await me("/collections/"+encodeURIComponent(c.symbol)+"/activities?offset=0&limit=30",0));
        globalScan.succeeded++;
        for (const a of acts) {
          const type = String(a.type || "").toLowerCase();
          const price = Number(a.price);
          if (!/buy|sale|acceptbid/.test(type) || !Number.isFinite(price) || price <= 0 || !a.signature) continue;
          globalSales.set(a.signature+":"+(a.tokenMint||""), {
            ...a, collectionSymbol:c.symbol,
            collectionName:c.name || a.collection || c.symbol,
            collectionImage:c.image || null
          });
        }
      } catch(e) {
        globalScan.failed++; globalScan.lastError = e.message;
        console.error("Magic Eden sales scan failed",c.symbol,e.message);
      }
      globalScan.checked++;
      if (lane === "hot") globalScan.hotChecked++; else globalScan.backgroundChecked++;
      await sleep(1050);
    }
    if (lane === "hot") globalScan.hotOffset = offset + collections.length >= 500 ? 0 : offset + collections.length;
    else globalScan.backgroundOffset = offset + collections.length >= 500000 ? 500 : offset + collections.length;
    globalScan.batches++;
    globalScan.lastBatchAt = new Date().toISOString();
    const cutoff = Math.floor(Date.now()/1000)-604800;
    for (const [key,value] of globalSales) if (Number(value.blockTime||0) < cutoff) globalSales.delete(key);
    while (globalSales.size > 5000) globalSales.delete(globalSales.keys().next().value);
    console.log("Magic Eden sales lane batch",lane,{checked:globalScan.checked,sales:globalSales.size,hotOffset:globalScan.hotOffset,backgroundOffset:globalScan.backgroundOffset});
  } catch(e) {
    globalScan.lastError = e.message;
    console.error("Magic Eden "+lane+" scan lane failed",e.message);
  } finally {
    globalScan[lane+"Running"] = false;
    setTimeout(()=>scanSalesLane(lane),100);
  }
}
scanSalesLane("hot");
setTimeout(()=>scanSalesLane("background"),500);
app.get("/api/sales",(_req,res)=>{
 const items=[...globalSales.values()].sort((a,b)=>Number(b.blockTime||0)-Number(a.blockTime||0));
 res.json({
  items, scannedCollections:globalScan.checked, checkedCollections:globalScan.checked,
  totalCollections:null, successfulCollections:globalScan.succeeded, failedCollections:globalScan.failed,
  scanStatus:globalScan.lastError?"partial":((globalScan.hotRunning||globalScan.backgroundRunning)?"running":"active"),
  scanRunning:!!(globalScan.hotRunning||globalScan.backgroundRunning),
  batchesCompleted:globalScan.batches, hotCollectionsChecked:globalScan.hotChecked,
  backgroundCollectionsChecked:globalScan.backgroundChecked,
  nextOffset:globalScan.backgroundOffset, priorityOffset:globalScan.hotOffset,
  lastBatchAt:globalScan.lastBatchAt, source:"Magic Eden collection activities",
  note:"Priority lane continuously refreshes the first 500 directory collections; background lane rotates through the wider directory. This is not a real-time global marketplace event stream."
 });
});
scanGlobalBatch();
setInterval(scanGlobalBatch,70000);

app.listen(PORT, () => console.log("SOL SCANNER V2 listening on "+PORT));
