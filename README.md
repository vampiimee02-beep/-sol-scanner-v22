# SOL SCANNER V2

Magic Eden-only Solana NFT scanner. Four tabs: Sales, Collection Directory, New Collections, Mint Search.

## Data integrity
- Reads from Magic Eden's public Solana API only.
- Sales are collected by scanning collection activity endpoints; this is **not** a global marketplace feed.
- Only activity records with a recognized buy/sale type, positive API-reported price, and signature are shown.
- Collection coverage is limited per scan to respect Magic Eden's public API rate limits (120 requests/minute, 2 requests/second). Directory pagination is separate.
- No synthetic rows, estimated prices, or on-chain price reconstruction.

## Run
`npm install`
`npm start`

Optional `MAGIC_EDEN_API_KEY` can be set if Magic Eden provides one for your account. Public read endpoints are documented as free with default 120 QPM.
