const express = require("express");
const path = require("path");
const WebSocket = require("ws");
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
let discoveryOffset = 0;
async function refreshDiscoveredCollections() {
  try {
    // Walk the complete Magic Eden directory 500 rows at a time instead of
    // repeatedly reading only its first page. Do not rely on listedCount:
    // many valid collection rows omit that field.
    const rows = asArray(await me("/collections?offset=" + discoveryOffset + "&limit=500", 0));
    const now = new Date().toISOString();
    for (const c of rows) {
      if (!c || !c.symbol || c.isFlagged === true) continue;
      const previous = discoveredCollections.get(c.symbol);
      discoveredCollections.set(c.symbol, {
        ...c,
        firstSeenAt: previous ? previous.firstSeenAt : now,
        firstSeenOrder: previous ? previous.firstSeenOrder : ++discoverySequence
      });
    }
    if (rows.length < 500) discoveryOffset = 0;
    else discoveryOffset += 500;
    while (discoveredCollections.size > 2000) {
      const oldest = [...discoveredCollections.entries()].sort((a,b)=>a[1].firstSeenOrder-b[1].firstSeenOrder)[0];
      if (oldest) discoveredCollections.delete(oldest[0]); else break;
    }
    console.log("Magic Eden directory discovery refreshed", {
      directoryRows: rows.length, nextOffset: discoveryOffset,
      tradeableTracked: discoveredCollections.size
    });
  } catch(e) { console.error("Directory discovery refresh failed", e.message); }
}
app.get("/api/new-collections", (_req,res) => {
  const items = [...discoveredCollections.values()].sort((a,b)=>b.firstSeenOrder-a.firstSeenOrder);
  res.json({items, count:items.length, source:"Magic Eden collection directory", filter:"not flagged; directory discovery", sort:"first detected newest first"});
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
const LIVE_PROGRAMS = [
  "M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K",
  "mmm3XBJg5gk8XJxEKBvdgptZz6SgK4tXvn36sodowMc"
];
const liveState = { connected:false, subscribed:0, notifications:0, transactionsChecked:0, salesFound:0, lastEventAt:null, lastError:null, reconnects:0 };
const seenSignatures = new Set();
let backfillRunning = false;
let backfillLastRun = null;
let backfillCollectionsChecked = 0;
let backfillSalesFound = 0;
function pakistanDayStartSeconds() {
  const now = new Date();
  const local = new Date(now.getTime() + 5 * 60 * 60 * 1000);
  const midnightUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 5 * 60 * 60 * 1000;
  return Math.floor(midnightUtc / 1000);
}
function isCompletedSaleActivity(activity) {
  const type = String(activity?.type || activity?.txType || activity?.activityType || "").replace(/[_\\s-]/g, "").toLowerCase();
  return ["buynow","sellnow","acceptbid","sale"].includes(type) && Number(activity?.price) > 0;
}
async function backfillTodaySales() {
  if (backfillRunning) return;
  backfillRunning = true;
  backfillLastRun = new Date().toISOString();
  backfillCollectionsChecked = 0;
  backfillSalesFound = 0;
  try {
    const collections = [...discoveredCollections.values()];
    const cutoff = pakistanDayStartSeconds();
    console.log("Starting same-day Magic Eden sales backfill", { collections: collections.length, cutoff });
    for (const collection of collections) {
      try {
        const activities = asArray(await me("/collections/" + encodeURIComponent(collection.symbol) + "/activities?offset=0&limit=1000", 0));
        backfillCollectionsChecked++;
        for (const activity of activities) {
          if (!isCompletedSaleActivity(activity) || Number(activity.blockTime || 0) < cutoff) continue;
          const mint = activity.tokenMint || activity.tokenAddress;
          if (!mint || !activity.signature) continue;
          const key = activity.signature + ":" + mint;
          if (globalSales.has(key)) continue;
          globalSales.set(key, {
            ...activity,
            tokenMint: mint,
            collectionSymbol: activity.collectionSymbol || collection.symbol,
            collectionName: collection.name || activity.collection || collection.symbol,
            image: activity.image || collection.image || null,
            source: "Magic Eden same-day collection activity"
          });
          backfillSalesFound++;
        }
      } catch (e) {
        console.error("Historical collection backfill failed", collection.symbol, e.message);
      }
      await sleep(1050);
    }
    console.log("Same-day Magic Eden backfill complete", {
      collectionsChecked: backfillCollectionsChecked,
      salesAdded: backfillSalesFound
    });
  } catch (e) {
    console.error("Same-day Magic Eden backfill failed", e.message);
  } finally {
    backfillRunning = false;
  }
}

const wsEndpoint = process.env.SOLANA_WS_URL || "wss://api.mainnet.solana.com";

const signatureQueue = [];
const queuedSignatures = new Set();
let signatureWorkerRunning = false;
let rpcCooldownUntil = 0;
let rpcBackoffMs = 5000;
let droppedQueuedSignatures = 0;

function enqueueLiveSignature(signature) {
  if (!signature || seenSignatures.has(signature) || queuedSignatures.has(signature)) return;
  if (signatureQueue.length >= 3000) {
    const dropped = signatureQueue.shift();
    if (dropped) queuedSignatures.delete(dropped);
    droppedQueuedSignatures++;
  }
  signatureQueue.push(signature);
  queuedSignatures.add(signature);
  drainSignatureQueue();
}

async function drainSignatureQueue() {
  if (signatureWorkerRunning) return;
  signatureWorkerRunning = true;
  try {
    while (signatureQueue.length) {
      if (Date.now() < rpcCooldownUntil) await sleep(rpcCooldownUntil - Date.now());
      const signature = signatureQueue.shift();
      queuedSignatures.delete(signature);
      await inspectLiveSignature(signature);
      await sleep(1200);
    }
  } finally {
    signatureWorkerRunning = false;
    if (signatureQueue.length) drainSignatureQueue();
  }
}
async function inspectLiveSignature(signature) {
  if (!signature || seenSignatures.has(signature)) return;
  seenSignatures.add(signature);
  if (seenSignatures.size > 20000) seenSignatures.delete(seenSignatures.values().next().value);
  try {
    const tx = await solanaRpc("getTransaction", [signature, {
      encoding:"jsonParsed", commitment:"confirmed", maxSupportedTransactionVersion:0
    }]);
    liveState.transactionsChecked++;
    rpcBackoffMs = 5000;
    if (!tx) return;
    const pre = tx.meta?.preTokenBalances || [];
    const post = tx.meta?.postTokenBalances || [];
    const before = new Map(pre.filter(x=>Number(x.uiTokenAmount?.decimals)===0).map(x=>[x.mint,x]));
    const after = new Map(post.filter(x=>Number(x.uiTokenAmount?.decimals)===0).map(x=>[x.mint,x]));
    const candidates = new Set();
    for (const mint of new Set([...before.keys(),...after.keys()])) {
      const a=before.get(mint), b=after.get(mint);
      const ao=a?.owner||"", bo=b?.owner||"";
      const aa=Number(a?.uiTokenAmount?.uiAmount||0), ba=Number(b?.uiTokenAmount?.uiAmount||0);
      if ((aa>0 && ba>0 && ao!==bo) || (aa>0 && ba===0) || (aa===0 && ba>0)) candidates.add(mint);
    }
    for (const mint of candidates) {
      try {
        const [token, activities] = await Promise.all([
          me("/tokens/"+encodeURIComponent(mint),20000),
          me("/tokens/"+encodeURIComponent(mint)+"/activities?offset=0&limit=20",5000)
        ]);
        const match=asArray(activities).find(a=>{
          const type=String(a.type||a.txType||a.activityType||"").replace(/[_\s-]/g,"").toLowerCase();
          return a.signature===signature && ["buynow","sellnow","acceptbid","sale"].includes(type);
        });
        if (!match) continue;
        const price=Number(match.price);
        if (!Number.isFinite(price)||price<=0) continue;
        const collection=token.collection||{};
        globalSales.set(signature+":"+mint,{
          ...match, tokenMint:mint, collectionSymbol:collection.symbol||token.collectionSymbol||null,
          collectionName:collection.name||token.collectionName||token.name||"Magic Eden sale",
          image:token.image||token.img||null, collectionImage:collection.image||null,
          source:"Magic Eden confirmed activity"
        });
        liveState.salesFound++;
        console.log("Live Magic Eden sale confirmed",{signature,mint,price});
      } catch(e) { liveState.lastError=e.message; }
    }
    const cutoff=Math.floor(Date.now()/1000)-604800;
    for(const [key,value] of globalSales) if(Number(value.blockTime||0)<cutoff) globalSales.delete(key);
    while(globalSales.size>5000) globalSales.delete(globalSales.keys().next().value);
  } catch(e) {
    liveState.lastError=e.message;
    console.error("Live transaction lookup failed",e.message);
    if (/too many requests|429/i.test(e.message)) {
      seenSignatures.delete(signature);
      if (!queuedSignatures.has(signature)) {
        signatureQueue.push(signature);
        queuedSignatures.add(signature);
      }
      rpcCooldownUntil = Date.now() + rpcBackoffMs;
      rpcBackoffMs = Math.min(60000, rpcBackoffMs * 2);
    }
  }
}

function connectLiveFeed() {
  const ws=new WebSocket(wsEndpoint);
  let nextId=1;
  const requestMap=new Map();
  ws.on("open",()=>{
    liveState.connected=true; liveState.lastError=null;
    LIVE_PROGRAMS.forEach(program=>{
      const id=nextId++;
      requestMap.set(id,program);
      ws.send(JSON.stringify({jsonrpc:"2.0",id,method:"logsSubscribe",params:[{mentions:[program]},{commitment:"confirmed"}]}));
    });
    console.log("Public Solana live WebSocket connected");
  });
  ws.on("message",raw=>{
    let msg; try{msg=JSON.parse(raw.toString())}catch(_){return}
    if(msg.id && requestMap.has(msg.id)){
      if(msg.error) liveState.lastError=msg.error.message||"WebSocket subscription rejected";
      else liveState.subscribed++;
      return;
    }
    if(msg.method!=="logsNotification") return;
    const value=msg.params?.result?.value;
    if(!value || value.err) return;
    liveState.notifications++; liveState.lastEventAt=new Date().toISOString();
    enqueueLiveSignature(value.signature);
  });
  ws.on("error",e=>{liveState.lastError=e.message;});
  ws.on("close",()=>{
    liveState.connected=false; liveState.subscribed=0; liveState.reconnects++;
    setTimeout(connectLiveFeed,5000);
  });
}
connectLiveFeed();
setTimeout(backfillTodaySales, 15000);
setInterval(backfillTodaySales, 20 * 60 * 1000);

app.get("/api/legacy-probe", async (req,res) => {
  const symbol = String(req.query.symbol || "space_runners").replace(/[^a-zA-Z0-9_-]/g, "").slice(0,80);
  if (!symbol) return res.status(400).json({error:"A collection symbol is required"});
  try {
    // The old /rpc/getGlobalActivitiesByQuery endpoint is deprecated.
    // Use the currently documented public Solana collection-activities endpoint instead.
    const data = await me("/collections/" + encodeURIComponent(symbol) + "/activities?offset=0&limit=100", 0);
    const rows = asArray(data);
    res.json({
      ok:true, status:200, symbol, count:rows.length,
      sample:rows.slice(0,10).map(x=>({
        type:x.type, price:x.price, blockTime:x.blockTime, signature:x.signature,
        tokenMint:x.tokenMint, buyer:x.buyer, seller:x.seller,
        collectionSymbol:x.collectionSymbol
      })),
      endpoint:"/v2/collections/{symbol}/activities",
      note:"This is collection history, not a marketplace-wide global feed."
    });
  } catch(e) {
    res.status(502).json({ok:false,status:502,symbol,count:0,sample:[],error:e.message});
  }
});

app.get("/api/sales",(_req,res)=>{
 const items=[...globalSales.values()].sort((a,b)=>Number(b.blockTime||0)-Number(a.blockTime||0));
 res.json({items,scanStatus:liveState.connected?"live":"reconnecting",scanRunning:liveState.connected,
  source:"Magic Eden confirmed sale activities via public Solana WebSocket",
  live:{...liveState,programs:LIVE_PROGRAMS.length,backfillRunning,backfillLastRun,backfillCollectionsChecked,backfillSalesFound},
  note:"Near-real-time Magic Eden program event listener. Confirmed sale prices are taken from matching Magic Eden token activity records; shared public RPC may rate-limit or drop connections."});
});

app.listen(PORT, () => console.log("SOL SCANNER V2 listening on "+PORT));
