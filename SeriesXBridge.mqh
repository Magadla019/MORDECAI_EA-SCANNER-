//+------------------------------------------------------------------+
//|                                               SeriesXBridge.mqh  |
//|  Connects an EA running in YOUR MT5 terminal to the SERIES X     |
//|  ULTRA app. The app is the control centre; the EA keeps all of   |
//|  its own strategy and risk rules.                                 |
//|                                                                    |
//|  What it does                                                      |
//|   - Every few seconds sends this account's balance, equity,       |
//|     open positions and floating P/L to the app.                   |
//|   - Sends this broker's real symbol list and contract specs.      |
//|   - Receives START/STOP, allowed symbols, max positions, max lot. |
//|   - Executes scanner signals when you press EXECUTE in the app,   |
//|     after checking everything again locally, and reports back     |
//|     only when the broker has really filled the order.             |
//|                                                                    |
//|  One terminal/account = one token. Use a different token for each  |
//|  of your five accounts (app > MT5 > card > EA TOKEN).             |
//+------------------------------------------------------------------+
#ifndef SERIESX_BRIDGE_MQH
#define SERIESX_BRIDGE_MQH

#include <Trade\Trade.mqh>

input group "=== SERIES X ULTRA app connection ==="
input string SX_BackendURL      = "https://YOUR-BACKEND.onrender.com"; // Backend URL (also allow it in Tools > Options > Expert Advisors > WebRequest)
input string SX_Token           = "";        // This account's EA TOKEN from the app
input int    SX_PollSeconds     = 5;         // How often to talk to the app
input double SX_SignalRiskPct   = 0.5;       // Risk per EXECUTEd scanner signal (% of balance), capped by the app's max lot
input long   SX_Magic           = 777001;    // Magic number for trades placed by EXECUTE
input bool   SX_StopIfOffline   = true;      // Stop opening NEW trades if the app cannot be reached for 2 minutes

CTrade   g_sxTrade;
bool     g_sxRunning    = false;
string   g_sxAllowed[];
int      g_sxMaxPos     = 0;
double   g_sxMaxLot     = 0.0;
datetime g_sxLastPoll   = 0;
datetime g_sxLastOk     = 0;
datetime g_sxLastSyms   = 0;
string   g_sxStatus     = "App: starting";

//------------------------------------------------------------------ JSON helpers (small, enough for our payloads)
string SX_Esc(string s)
  {
   StringReplace(s, "\\", "\\\\");
   StringReplace(s, "\"", "\\\"");
   return s;
  }

int SX_FindKey(const string json, const string key)
  {
   string pat = "\"" + key + "\"";
   int len = StringLen(json);
   int p = StringFind(json, pat, 0);
   while(p >= 0)
     {
      int q = p + StringLen(pat);
      while(q < len && StringGetCharacter(json, q) == ' ') q++;
      if(q < len && StringGetCharacter(json, q) == ':') return q + 1;
      p = StringFind(json, pat, p + 1);
     }
   return -1;
  }

string SX_JsonStr(const string json, const string key)
  {
   int p = SX_FindKey(json, key);
   int len = StringLen(json);
   if(p < 0) return "";
   while(p < len && StringGetCharacter(json, p) == ' ') p++;
   if(p >= len || StringGetCharacter(json, p) != '"') return "";
   p++;
   string out = "";
   while(p < len)
     {
      ushort c = StringGetCharacter(json, p);
      if(c == '\\') { p++; if(p < len) out += ShortToString(StringGetCharacter(json, p)); }
      else if(c == '"') break;
      else out += ShortToString(c);
      p++;
     }
   return out;
  }

double SX_JsonNum(const string json, const string key, double def = 0.0)
  {
   int p = SX_FindKey(json, key);
   int len = StringLen(json);
   if(p < 0) return def;
   while(p < len && StringGetCharacter(json, p) == ' ') p++;
   int e = p;
   while(e < len)
     {
      ushort c = StringGetCharacter(json, e);
      if(c == ',' || c == '}' || c == ']') break;
      e++;
     }
   string v = StringSubstr(json, p, e - p);
   StringTrimLeft(v); StringTrimRight(v);
   if(v == "" || v == "null" || StringGetCharacter(v, 0) == '"') return def;
   return StringToDouble(v);
  }

bool SX_JsonBool(const string json, const string key)
  {
   int p = SX_FindKey(json, key);
   int len = StringLen(json);
   if(p < 0) return false;
   while(p < len && StringGetCharacter(json, p) == ' ') p++;
   return (StringSubstr(json, p, 4) == "true");
  }

// Returns the {...} or [...] that follows "key":
string SX_JsonBlock(const string json, const string key, ushort open, ushort close)
  {
   int p = SX_FindKey(json, key);
   int len = StringLen(json);
   if(p < 0) return "";
   while(p < len && StringGetCharacter(json, p) == ' ') p++;
   if(p >= len || StringGetCharacter(json, p) != open) return "";
   int depth = 0, start = p;
   bool inStr = false;
   for(int i = p; i < len; i++)
     {
      ushort c = StringGetCharacter(json, i);
      if(inStr) { if(c == '\\') i++; else if(c == '"') inStr = false; continue; }
      if(c == '"') { inStr = true; continue; }
      if(c == open) depth++;
      else if(c == close) { depth--; if(depth == 0) return StringSubstr(json, start, i - start + 1); }
     }
   return "";
  }

int SX_SplitObjects(const string arr, string &out[])
  {
   ArrayResize(out, 0);
   int depth = 0, start = -1, len = StringLen(arr);
   bool inStr = false;
   for(int i = 0; i < len; i++)
     {
      ushort c = StringGetCharacter(arr, i);
      if(inStr) { if(c == '\\') i++; else if(c == '"') inStr = false; continue; }
      if(c == '"') { inStr = true; continue; }
      if(c == '{') { if(depth == 0) start = i; depth++; }
      else if(c == '}')
        {
         depth--;
         if(depth == 0 && start >= 0)
           {
            int n = ArraySize(out);
            ArrayResize(out, n + 1);
            out[n] = StringSubstr(arr, start, i - start + 1);
            start = -1;
           }
        }
     }
   return ArraySize(out);
  }

int SX_StrArray(const string arr, string &out[])
  {
   ArrayResize(out, 0);
   int len = StringLen(arr);
   bool inStr = false;
   string cur = "";
   for(int i = 0; i < len; i++)
     {
      ushort c = StringGetCharacter(arr, i);
      if(inStr)
        {
         if(c == '\\') { i++; if(i < len) cur += ShortToString(StringGetCharacter(arr, i)); }
         else if(c == '"') { inStr = false; int n = ArraySize(out); ArrayResize(out, n + 1); out[n] = cur; cur = ""; }
         else cur += ShortToString(c);
        }
      else if(c == '"') inStr = true;
     }
   return ArraySize(out);
  }

//------------------------------------------------------------------ HTTP
bool SX_Post(const string path, const string body, string &response)
  {
   char data[], res[];
   string rh;
   int n = StringToCharArray(body, data, 0, WHOLE_ARRAY, CP_UTF8);
   if(n > 0) ArrayResize(data, n - 1);
   ResetLastError();
   int code = WebRequest("POST", SX_BackendURL + path, "Content-Type: application/json\r\n", 7000, data, res, rh);
   if(code == -1)
     {
      int e = GetLastError();
      g_sxStatus = (e == 4060) ? "App: add the backend URL under Tools > Options > Expert Advisors > Allow WebRequest"
                               : "App: network error " + IntegerToString(e);
      return false;
     }
   response = CharArrayToString(res, 0, -1, CP_UTF8);
   if(code != 200)
     {
      g_sxStatus = "App: HTTP " + IntegerToString(code) + " " + StringSubstr(response, 0, 100);
      return false;
     }
   return true;
  }

//------------------------------------------------------------------ account + positions payload
string SX_AccountType()
  {
   ENUM_ACCOUNT_TRADE_MODE m = (ENUM_ACCOUNT_TRADE_MODE)AccountInfoInteger(ACCOUNT_TRADE_MODE);
   return (m == ACCOUNT_TRADE_MODE_REAL) ? "live" : "demo";   // demo and contest both count as demo
  }

string SX_PositionsJson()
  {
   string j = "[";
   bool first = true;
   for(int i = 0; i < PositionsTotal(); i++)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      string sym = PositionGetString(POSITION_SYMBOL);
      int dg = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
      if(!first) j += ",";
      first = false;
      j += "{\"ticket\":" + IntegerToString((long)t) +
           ",\"symbol\":\"" + SX_Esc(sym) + "\"" +
           ",\"type\":\"" + (PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? "buy" : "sell") + "\"" +
           ",\"volume\":" + DoubleToString(PositionGetDouble(POSITION_VOLUME), 2) +
           ",\"price_open\":" + DoubleToString(PositionGetDouble(POSITION_PRICE_OPEN), dg) +
           ",\"sl\":" + DoubleToString(PositionGetDouble(POSITION_SL), dg) +
           ",\"tp\":" + DoubleToString(PositionGetDouble(POSITION_TP), dg) +
           ",\"profit\":" + DoubleToString(PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP), 2) +
           "}";
     }
   return j + "]";
  }

//------------------------------------------------------------------ symbols (real broker names + specs)
void SX_SendSymbols()
  {
   int total = SymbolsTotal(false);
   if(total <= 0) return;
   string batch = IntegerToString((long)TimeGMT()) + IntegerToString((int)(GetTickCount() % 1000));
   int per = 50;
   int parts = (total + per - 1) / per;
   for(int part = 1; part <= parts; part++)
     {
      string body = "{\"device_token\":\"" + SX_Esc(SX_Token) + "\",\"batch\":\"" + batch + "\",\"part\":" + IntegerToString(part) +
                    ",\"parts\":" + IntegerToString(parts) + ",\"symbols\":[";
      bool first = true;
      int lo = (part - 1) * per, hi = MathMin(total, part * per);
      for(int i = lo; i < hi; i++)
        {
         string n = SymbolName(i, false);
         if(n == "") continue;
         if(!first) body += ",";
         first = false;
         body += "{\"name\":\"" + SX_Esc(n) + "\"" +
                 ",\"description\":\"" + SX_Esc(SymbolInfoString(n, SYMBOL_DESCRIPTION)) + "\"" +
                 ",\"digits\":" + IntegerToString((int)SymbolInfoInteger(n, SYMBOL_DIGITS)) +
                 ",\"contract_size\":" + DoubleToString(SymbolInfoDouble(n, SYMBOL_TRADE_CONTRACT_SIZE), 4) +
                 ",\"tick_size\":" + DoubleToString(SymbolInfoDouble(n, SYMBOL_TRADE_TICK_SIZE), 8) +
                 ",\"tick_value\":" + DoubleToString(SymbolInfoDouble(n, SYMBOL_TRADE_TICK_VALUE), 8) +
                 ",\"volume_min\":" + DoubleToString(SymbolInfoDouble(n, SYMBOL_VOLUME_MIN), 4) +
                 ",\"volume_max\":" + DoubleToString(SymbolInfoDouble(n, SYMBOL_VOLUME_MAX), 4) +
                 ",\"volume_step\":" + DoubleToString(SymbolInfoDouble(n, SYMBOL_VOLUME_STEP), 4) +
                 ",\"trade_mode\":" + IntegerToString((int)SymbolInfoInteger(n, SYMBOL_TRADE_MODE)) + "}";
        }
      body += "]}";
      string r;
      if(!SX_Post("/api/ea/symbols", body, r)) return;
     }
   g_sxLastSyms = TimeCurrent();
  }

//------------------------------------------------------------------ order helpers
void SX_Ack(const string id, bool ok, long ticket, double price, double vol, const string msg)
  {
   string body = "{\"device_token\":\"" + SX_Esc(SX_Token) + "\",\"command_id\":\"" + SX_Esc(id) + "\",\"status\":\"" + (ok ? "done" : "failed") +
                 "\",\"ticket\":" + IntegerToString(ticket) + ",\"price\":" + DoubleToString(price, 8) +
                 ",\"volume\":" + DoubleToString(vol, 4) + ",\"message\":\"" + SX_Esc(msg) + "\"}";
   string r;
   SX_Post("/api/ea/ack", body, r);
  }

// Has this command already produced a position? (protects against double orders after retries/reconnects)
long SX_FindByTag(const string tag)
  {
   for(int i = 0; i < PositionsTotal(); i++)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(StringFind(PositionGetString(POSITION_COMMENT), tag) >= 0) return (long)t;
     }
   if(HistorySelect(TimeCurrent() - 3 * 86400, TimeCurrent() + 60))
     {
      for(int i = HistoryDealsTotal() - 1; i >= 0; i--)
        {
         ulong d = HistoryDealGetTicket(i);
         if(d == 0) continue;
         if(HistoryDealGetInteger(d, DEAL_ENTRY) != DEAL_ENTRY_IN) continue;
         if(StringFind(HistoryDealGetString(d, DEAL_COMMENT), tag) >= 0) return (long)HistoryDealGetInteger(d, DEAL_POSITION_ID);
        }
     }
   return 0;
  }

double SX_FloorVol(const string sym, double v)
  {
   double step = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   if(step <= 0) step = 0.01;
   return NormalizeDouble(MathFloor(v / step + 1e-9) * step, (int)MathMax(0.0, MathRound(-MathLog10(step))));
  }

// Lot size from THIS account's balance and THIS broker's contract specs.
double SX_LotsForRisk(const string sym, double slDist, double capLot)
  {
   double tv = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tv <= 0) tv = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE);
   double ts = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   if(tv <= 0 || ts <= 0 || slDist <= 0) return 0.0;
   double riskMoney = AccountInfoDouble(ACCOUNT_BALANCE) * SX_SignalRiskPct / 100.0;
   double lossPerLot = slDist / ts * tv;
   double lots = SX_FloorVol(sym, riskMoney / lossPerLot);
   double vmin = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN), vmax = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   if(lots < vmin) lots = vmin;
   if(lots > vmax) lots = vmax;
   if(capLot > 0 && lots > capLot) lots = SX_FloorVol(sym, capLot);
   if(lots < vmin) return 0.0;
   if(lots * lossPerLot > riskMoney * 2.0) return 0.0;      // minimum lot would risk far more than intended
   return lots;
  }

bool SX_SymbolAllowed(const string sym)
  {
   for(int i = 0; i < ArraySize(g_sxAllowed); i++)
      if(StringCompare(sym, g_sxAllowed[i], false) == 0) return true;
   return false;
  }

//------------------------------------------------------------------ execute one scanner signal
void SX_ExecuteSignal(const string cmd)
  {
   string id   = SX_JsonStr(cmd, "id");
   string side = SX_JsonStr(cmd, "side");
   string sym  = SX_JsonStr(cmd, "symbol");
   double sl = SX_JsonNum(cmd, "sl"), tp = SX_JsonNum(cmd, "tp");
   double eLow = SX_JsonNum(cmd, "entry_low", 0), eHigh = SX_JsonNum(cmd, "entry_high", 0);
   double capLot = SX_JsonNum(cmd, "max_lot"), expires = SX_JsonNum(cmd, "expires_at");
   int capPos = (int)SX_JsonNum(cmd, "max_positions");
   string tag = "SX-" + StringSubstr(id, 0, 8);
   if(id == "") return;

   long existing = SX_FindByTag(tag);                                  // never place the same signal twice
   if(existing > 0) { SX_Ack(id, true, existing, 0, 0, "already executed"); return; }

   if(expires > 0 && (double)TimeGMT() * 1000.0 > expires + 30000.0) { SX_Ack(id, false, 0, 0, 0, "Signal expired before the EA could act"); return; }
   if(!g_sxRunning)                    { SX_Ack(id, false, 0, 0, 0, "EA is stopped for this account"); return; }
   if(!SX_SymbolAllowed(sym))          { SX_Ack(id, false, 0, 0, 0, "Symbol " + sym + " is not in this account's allowed list"); return; }
   if(!SymbolSelect(sym, true))        { SX_Ack(id, false, 0, 0, 0, "Symbol " + sym + " is not available at this broker"); return; }
   if((ENUM_SYMBOL_TRADE_MODE)SymbolInfoInteger(sym, SYMBOL_TRADE_MODE) != SYMBOL_TRADE_MODE_FULL)
                                       { SX_Ack(id, false, 0, 0, 0, "Trading is not currently allowed on " + sym); return; }
   int maxPos = g_sxMaxPos > 0 ? g_sxMaxPos : capPos;
   if(capPos > 0 && capPos < maxPos) maxPos = capPos;
   if(maxPos > 0 && PositionsTotal() >= maxPos) { SX_Ack(id, false, 0, 0, 0, "Maximum positions reached"); return; }

   MqlTick tick;
   if(!SymbolInfoTick(sym, tick) || tick.ask <= 0 || tick.bid <= 0) { SX_Ack(id, false, 0, 0, 0, "No price for " + sym); return; }
   bool buy = (side == "buy");
   if(!buy && side != "sell") { SX_Ack(id, false, 0, 0, 0, "Bad signal side"); return; }
   double price = buy ? tick.ask : tick.bid;
   int dg = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   double pt = SymbolInfoDouble(sym, SYMBOL_POINT);

   if((buy && !(sl < price && (tp == 0 || tp > price))) || (!buy && !(sl > price && (tp == 0 || tp < price))))
     { SX_Ack(id, false, 0, 0, 0, "Stop loss / take profit are on the wrong side of the current price"); return; }

   double slDist = MathAbs(price - sl);
   if(eLow > 0 && eHigh > 0)                                           // price must still be near the signal's entry zone
     {
      double outside = (price > eHigh) ? price - eHigh : (price < eLow ? eLow - price : 0.0);
      if(outside > slDist * 0.5) { SX_Ack(id, false, 0, 0, 0, "Price has moved too far from the signal's entry zone"); return; }
     }
   double stopsLvl = (double)SymbolInfoInteger(sym, SYMBOL_TRADE_STOPS_LEVEL) * pt;
   if(slDist < stopsLvl) { SX_Ack(id, false, 0, 0, 0, "Stop loss is closer than the broker's minimum distance"); return; }

   double lots = SX_LotsForRisk(sym, slDist, capLot);
   if(lots <= 0) { SX_Ack(id, false, 0, 0, 0, "Lot size does not fit this account's risk and the broker's volume rules"); return; }

   double margin = 0;
   if(OrderCalcMargin(buy ? ORDER_TYPE_BUY : ORDER_TYPE_SELL, sym, lots, price, margin) && margin > AccountInfoDouble(ACCOUNT_MARGIN_FREE) * 0.8)
     { SX_Ack(id, false, 0, 0, 0, "Not enough free margin"); return; }

   g_sxTrade.SetExpertMagicNumber(SX_Magic);
   g_sxTrade.SetDeviationInPoints(30);
   g_sxTrade.SetTypeFillingBySymbol(sym);
   sl = NormalizeDouble(sl, dg);
   tp = (tp > 0) ? NormalizeDouble(tp, dg) : 0.0;
   bool ok = buy ? g_sxTrade.Buy(lots, sym, 0.0, sl, tp, tag) : g_sxTrade.Sell(lots, sym, 0.0, sl, tp, tag);
   uint rc = g_sxTrade.ResultRetcode();
   if(ok && (rc == TRADE_RETCODE_DONE || rc == TRADE_RETCODE_PLACED))
     {
      long ticket = (long)g_sxTrade.ResultDeal();
      if(ticket <= 0) ticket = (long)g_sxTrade.ResultOrder();
      SX_Ack(id, ticket > 0, ticket, g_sxTrade.ResultPrice(), g_sxTrade.ResultVolume(), "");
      Print("SERIES X ULTRA: executed ", side, " ", lots, " ", sym, " ticket ", ticket);
     }
   else
     {
      SX_Ack(id, false, 0, 0, 0, "Broker rejected: " + g_sxTrade.ResultRetcodeDescription());
      Print("SERIES X ULTRA: order rejected ", rc, " ", g_sxTrade.ResultRetcodeDescription());
     }
  }

//------------------------------------------------------------------ one round trip with the app
void SX_Poll()
  {
   string body = "{\"device_token\":\"" + SX_Esc(SX_Token) + "\"" +
      ",\"account\":" + IntegerToString((long)AccountInfoInteger(ACCOUNT_LOGIN)) +
      ",\"broker\":\"" + SX_Esc(AccountInfoString(ACCOUNT_COMPANY)) + "\"" +
      ",\"server\":\"" + SX_Esc(AccountInfoString(ACCOUNT_SERVER)) + "\"" +
      ",\"currency\":\"" + AccountInfoString(ACCOUNT_CURRENCY) + "\"" +
      ",\"leverage\":" + IntegerToString((long)AccountInfoInteger(ACCOUNT_LEVERAGE)) +
      ",\"account_type\":\"" + SX_AccountType() + "\"" +
      ",\"balance\":" + DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2) +
      ",\"equity\":" + DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2) +
      ",\"margin\":" + DoubleToString(AccountInfoDouble(ACCOUNT_MARGIN), 2) +
      ",\"free_margin\":" + DoubleToString(AccountInfoDouble(ACCOUNT_MARGIN_FREE), 2) +
      ",\"margin_level\":" + DoubleToString(AccountInfoDouble(ACCOUNT_MARGIN_LEVEL), 2) +
      ",\"positions\":" + SX_PositionsJson() + "}";
   string resp;
   if(!SX_Post("/api/ea/poll", body, resp)) return;

   g_sxLastOk = TimeCurrent();
   string cfg = SX_JsonBlock(resp, "config", '{', '}');
   g_sxRunning = SX_JsonBool(cfg, "running");
   SX_StrArray(SX_JsonBlock(cfg, "allowed_symbols", '[', ']'), g_sxAllowed);
   g_sxMaxPos = (int)SX_JsonNum(cfg, "max_positions");
   g_sxMaxLot = SX_JsonNum(cfg, "max_lot");
   g_sxStatus = g_sxRunning ? "App: RUNNING (" + IntegerToString(ArraySize(g_sxAllowed)) + " symbols, max " + IntegerToString(g_sxMaxPos) + " pos, max lot " + DoubleToString(g_sxMaxLot, 2) + ")"
                            : "App: STOPPED (press START in the app)";

   string objs[];
   int n = SX_SplitObjects(SX_JsonBlock(resp, "commands", '[', ']'), objs);
   for(int i = 0; i < n; i++)
      if(SX_JsonStr(objs[i], "type") == "signal") SX_ExecuteSignal(objs[i]);
  }

//------------------------------------------------------------------ public API for your EA
bool SX_Init()
  {
   if(SX_Token == "") { g_sxStatus = "App: paste this account's EA TOKEN into SX_Token"; Print("SERIES X ULTRA: ", g_sxStatus); return false; }
   g_sxTrade.SetExpertMagicNumber(SX_Magic);
   g_sxStatus = "App: connecting";
   return true;
  }

// Call once per second from OnTimer().
void SX_OnTimer()
  {
   if(SX_Token == "") return;
   datetime now = TimeCurrent();
   if(now - g_sxLastPoll >= SX_PollSeconds)
     {
      g_sxLastPoll = now;
      SX_Poll();
     }
   if(g_sxLastOk > 0 && (g_sxLastSyms == 0 || now - g_sxLastSyms > 6 * 3600)) SX_SendSymbols();
  }

// Is the app telling this account to trade right now?
bool SX_Running()
  {
   if(!g_sxRunning) return false;
   if(SX_StopIfOffline && TimeCurrent() - g_sxLastOk > 120) return false;
   return true;
  }

int    SX_MaxPositions() { return g_sxMaxPos; }
double SX_MaxLot()       { return g_sxMaxLot; }
string SX_Status()       { return g_sxStatus; }

// Gate for your own EA's entries: running + symbol allowed + room for another position.
bool SX_CanOpen(const string sym)
  {
   if(!SX_Running()) return false;
   if(!SX_SymbolAllowed(sym)) return false;
   if(g_sxMaxPos > 0 && PositionsTotal() >= g_sxMaxPos) return false;
   return true;
  }

// Clamp your EA's lot size to the max lot you set for this account in the app.
double SX_CapLots(const string sym, double lots)
  {
   if(g_sxMaxLot > 0 && lots > g_sxMaxLot) lots = g_sxMaxLot;
   return SX_FloorVol(sym, lots);
  }

#endif
