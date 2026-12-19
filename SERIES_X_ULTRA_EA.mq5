//+------------------------------------------------------------------+
//|                                                  SERIES_X_ULTRA_EA.mq5 |
//|  Trend-pullback expert advisor with strict risk management.       |
//|  Places trades with SL/TP, manages them, and protects the account.|
//+------------------------------------------------------------------+
#property copyright "SERIES_X_ULTRA_EA"
#property version   "2.00"
#property description "Trend + pullback + momentum confirmation. Fixed-% risk, SL/TP,"
#property description "breakeven, partial close, ATR trailing, daily loss and drawdown limits."

#include <Trade\Trade.mqh>
#include "SeriesXBridge.mqh"   // connects this EA to the SERIES X ULTRA app (keep the file next to this one)

CTrade trade;

//--- INPUTS -----------------------------------------------------------
input group "=== App control ==="
input bool   InpUseApp            = true;         // true = trade only when the app says START, only allowed symbols, within max positions / max lot

input group "=== General ==="
input long   InpMagic              = 20260101;     // Magic number (use the same on every chart to share limits)
input string InpTradeComment       = "SERIES_X_ULTRA_EA";// Order comment
input int    InpDeviationPoints    = 20;           // Max slippage (points)

input group "=== Risk management ==="
input double InpRiskPercent        = 0.5;          // Risk per trade (% of balance)
input double InpMaxLots            = 0.0;          // Hard lot cap (0 = none)
input double InpMaxDailyLossPct    = 2.5;          // Stop trading for the day at this loss (%)
input double InpMaxDrawdownPct     = 10.0;         // Stop trading when equity falls this % from its peak
input int    InpMaxTradesPerDay    = 3;            // Max new trades per day
input int    InpMaxConsecLosses    = 2;            // Pause for the day after this many losses in a row
input bool   InpCloseOnHalt        = true;         // Close open trades when a loss limit is hit
input bool   InpResetPeak          = false;        // true = reset the equity peak on start

input group "=== Trend filter (higher timeframe) ==="
input ENUM_TIMEFRAMES InpTrendTF   = PERIOD_H1;    // Trend timeframe
input int    InpTrendFastEMA       = 50;           // Fast EMA
input int    InpTrendSlowEMA       = 200;          // Slow EMA

input group "=== Entry (chart timeframe) ==="
input int    InpEntryEMA           = 21;           // Pullback EMA
input int    InpPullbackBars       = 4;            // Bars back to look for the pullback touch
input int    InpRSIPeriod          = 14;           // RSI period
input double InpRSIMinBuy          = 50.0;         // RSI minimum for buys
input double InpRSIMaxBuy          = 70.0;         // RSI maximum for buys
input double InpRSIMinSell         = 30.0;         // RSI minimum for sells
input double InpRSIMaxSell         = 50.0;         // RSI maximum for sells
input int    InpADXPeriod          = 14;           // ADX period
input double InpADXMin             = 20.0;         // Minimum ADX (trend strength)
input int    InpATRPeriod          = 14;           // ATR period
input double InpMinBodyRatio       = 0.5;          // Signal candle body / range minimum
input double InpMaxSpreadATRPct    = 15.0;         // Skip if spread > this % of ATR

input group "=== Stop loss / take profit ==="
input int    InpSwingBars          = 10;           // Swing lookback for stop loss
input double InpSLBufferATR        = 0.25;         // Buffer beyond the swing (x ATR)
input double InpMinSLATR           = 1.0;          // Minimum stop distance (x ATR)
input double InpMaxSLATR           = 3.0;          // Skip trade if stop is wider than this (x ATR)
input double InpRR                 = 2.0;          // Take profit (risk:reward)

input group "=== Trade management ==="
input bool   InpUseBreakeven       = true;         // Move SL to breakeven
input double InpBETriggerR         = 1.0;          // ...when profit reaches this many R
input double InpBELockR            = 0.1;          // ...and lock this many R
input bool   InpUsePartial         = true;         // Close part of the trade at breakeven trigger
input double InpPartialPct         = 50.0;         // % of volume to close
input bool   InpUseTrailing        = true;         // ATR trailing stop after breakeven
input double InpTrailATRMult       = 2.0;          // Trailing distance (x ATR)

input group "=== Time filters (broker server time) ==="
input bool   InpUseSession         = true;         // Only open trades inside the session
input int    InpStartHour          = 7;            // Session start hour
input int    InpEndHour            = 20;           // Session end hour
input bool   InpFridayClose        = true;         // Close everything on Friday evening
input int    InpFridayCloseHour    = 20;           // Friday close hour

//--- STATE --------------------------------------------------------------
int      hTrendFast = INVALID_HANDLE;
int      hTrendSlow = INVALID_HANDLE;
int      hEntryEMA  = INVALID_HANDLE;
int      hRSI       = INVALID_HANDLE;
int      hATR       = INVALID_HANDLE;
int      hADX       = INVALID_HANDLE;

double   g_peak          = 0.0;
bool     g_hardHalt      = false;
datetime g_dailyHaltDay  = 0;
double   g_todayPnl      = 0.0;
int      g_todayEntries  = 0;
int      g_consecLosses  = 0;
string   g_lastInfo      = "Waiting for signal";

//+------------------------------------------------------------------+
string PeakKey()
  {
   return "SERIESX_PEAK_" + IntegerToString((long)AccountInfoInteger(ACCOUNT_LOGIN)) + "_" + IntegerToString(InpMagic);
  }

//+------------------------------------------------------------------+
int OnInit()
  {
   if(InpRiskPercent <= 0.0 || InpRiskPercent > 5.0)
     {
      Print("SERIES_X_ULTRA_EA: risk percent must be between 0 and 5.");
      return(INIT_PARAMETERS_INCORRECT);
     }
   if(InpTrendFastEMA >= InpTrendSlowEMA)
     {
      Print("SERIES_X_ULTRA_EA: fast trend EMA must be smaller than slow trend EMA.");
      return(INIT_PARAMETERS_INCORRECT);
     }

   hTrendFast = iMA(_Symbol, InpTrendTF, InpTrendFastEMA, 0, MODE_EMA, PRICE_CLOSE);
   hTrendSlow = iMA(_Symbol, InpTrendTF, InpTrendSlowEMA, 0, MODE_EMA, PRICE_CLOSE);
   hEntryEMA  = iMA(_Symbol, _Period, InpEntryEMA, 0, MODE_EMA, PRICE_CLOSE);
   hRSI       = iRSI(_Symbol, _Period, InpRSIPeriod, PRICE_CLOSE);
   hATR       = iATR(_Symbol, _Period, InpATRPeriod);
   hADX       = iADX(_Symbol, _Period, InpADXPeriod);

   if(hTrendFast == INVALID_HANDLE || hTrendSlow == INVALID_HANDLE || hEntryEMA == INVALID_HANDLE ||
      hRSI == INVALID_HANDLE || hATR == INVALID_HANDLE || hADX == INVALID_HANDLE)
     {
      Print("SERIES_X_ULTRA_EA: failed to create indicator handles.");
      return(INIT_FAILED);
     }

   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpDeviationPoints);
   trade.SetTypeFillingBySymbol(_Symbol);

   string key = PeakKey();
   if(InpResetPeak || !GlobalVariableCheck(key))
      GlobalVariableSet(key, AccountInfoDouble(ACCOUNT_EQUITY));
   g_peak = GlobalVariableGet(key);

   Print("SERIES_X_ULTRA_EA started on ", _Symbol, " ", EnumToString((ENUM_TIMEFRAMES)_Period));
   if(InpUseApp) SX_Init();
   EventSetTimer(1);
   UpdatePanel();
   return(INIT_SUCCEEDED);
  }

//+------------------------------------------------------------------+
void OnDeinit(const int reason)
  {
   EventKillTimer();
   int handles[6];
   handles[0] = hTrendFast; handles[1] = hTrendSlow; handles[2] = hEntryEMA;
   handles[3] = hRSI;       handles[4] = hATR;       handles[5] = hADX;
   for(int i = 0; i < 6; i++)
      if(handles[i] != INVALID_HANDLE) IndicatorRelease(handles[i]);
   Comment("");
  }

//+------------------------------------------------------------------+
void OnTimer()
  {
   if(InpUseApp) SX_OnTimer();
  }

//+------------------------------------------------------------------+
void OnTick()
  {
   static datetime lastLimitCheck = 0;
   datetime now = TimeCurrent();
   if(now != lastLimitCheck)
     {
      lastLimitCheck = now;
      CheckLimits();
     }

   if(IsFridayCloseTime())
      CloseAll("Friday close");

   ManagePositions();

   if(!IsNewBar()) return;
   UpdatePanel();
   TryEntry();
  }

//+------------------------------------------------------------------+
bool IsNewBar()
  {
   static datetime lastBar = 0;
   datetime t = iTime(_Symbol, _Period, 0);
   if(t == 0) return false;
   if(t != lastBar)
     {
      lastBar = t;
      return true;
     }
   return false;
  }

datetime DayStart()
  {
   return iTime(_Symbol, PERIOD_D1, 0);
  }

//+------------------------------------------------------------------+
bool InSession()
  {
   if(!InpUseSession) return true;
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   if(InpStartHour == InpEndHour) return true;
   if(InpStartHour < InpEndHour)
      return (dt.hour >= InpStartHour && dt.hour < InpEndHour);
   return (dt.hour >= InpStartHour || dt.hour < InpEndHour);
  }

bool IsFridayCloseTime()
  {
   if(!InpFridayClose) return false;
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   return (dt.day_of_week == 5 && dt.hour >= InpFridayCloseHour);
  }

//+------------------------------------------------------------------+
bool HasPosition()
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      return true;
     }
   return false;
  }

void CloseAll(string reason)
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(trade.PositionClose(t))
         Print("SERIES_X_ULTRA_EA: closed #", t, " (", reason, ")");
     }
  }

//+------------------------------------------------------------------+
//| Today's realised result, number of entries and losing streak      |
//+------------------------------------------------------------------+
void UpdateDailyStats()
  {
   g_todayPnl = 0.0;
   g_todayEntries = 0;
   g_consecLosses = 0;

   datetime ds = DayStart();
   if(ds == 0) return;
   if(!HistorySelect(ds, TimeCurrent() + 3600)) return;

   double bal = AccountInfoDouble(ACCOUNT_BALANCE);
   int n = HistoryDealsTotal();
   for(int i = 0; i < n; i++)
     {
      ulong t = HistoryDealGetTicket(i);
      if(t == 0) continue;
      if(HistoryDealGetInteger(t, DEAL_MAGIC) != InpMagic) continue;
      long type = HistoryDealGetInteger(t, DEAL_TYPE);
      if(type != DEAL_TYPE_BUY && type != DEAL_TYPE_SELL) continue;

      long entry = HistoryDealGetInteger(t, DEAL_ENTRY);
      double net = HistoryDealGetDouble(t, DEAL_PROFIT) +
                   HistoryDealGetDouble(t, DEAL_COMMISSION) +
                   HistoryDealGetDouble(t, DEAL_SWAP);
      g_todayPnl += net;

      if(entry == DEAL_ENTRY_IN)
         g_todayEntries++;
      else if(entry == DEAL_ENTRY_OUT || entry == DEAL_ENTRY_OUT_BY)
        {
         if(net < -bal * 0.001) g_consecLosses++;
         else if(net > bal * 0.001) g_consecLosses = 0;
        }
     }
  }

double FloatingProfit()
  {
   double p = 0.0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      p += PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
     }
   return p;
  }

//+------------------------------------------------------------------+
//| Daily loss and max drawdown protection                            |
//+------------------------------------------------------------------+
void CheckLimits()
  {
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   if(eq > g_peak)
     {
      g_peak = eq;
      GlobalVariableSet(PeakKey(), g_peak);
     }

   double dd = (g_peak > 0.0) ? (g_peak - eq) / g_peak * 100.0 : 0.0;
   bool nowHard = (dd >= InpMaxDrawdownPct);
   if(nowHard && !g_hardHalt)
     {
      Print("SERIES_X_ULTRA_EA: MAX DRAWDOWN reached (", DoubleToString(dd, 2), "%). Trading stopped.");
      if(InpCloseOnHalt) CloseAll("max drawdown");
     }
   g_hardHalt = nowHard;

   UpdateDailyStats();
   double dayStartBal = AccountInfoDouble(ACCOUNT_BALANCE) - g_todayPnl;
   if(dayStartBal > 0.0)
     {
      double lossPct = -(g_todayPnl + FloatingProfit()) / dayStartBal * 100.0;
      if(lossPct >= InpMaxDailyLossPct && g_dailyHaltDay != DayStart())
        {
         g_dailyHaltDay = DayStart();
         Print("SERIES_X_ULTRA_EA: DAILY LOSS limit reached (", DoubleToString(lossPct, 2), "%). No more trades today.");
         if(InpCloseOnHalt) CloseAll("daily loss limit");
        }
     }
  }

bool TradingAllowed()
  {
   if(g_hardHalt) return false;
   if(g_dailyHaltDay != 0 && g_dailyHaltDay == DayStart()) return false;
   return true;
  }

//+------------------------------------------------------------------+
//| Position sizing                                                   |
//+------------------------------------------------------------------+
double FloorVolume(double lots)
  {
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   if(step <= 0.0) step = 0.01;
   double v = MathFloor(lots / step + 1e-9) * step;
   int digits = (int)MathMax(0.0, MathRound(-MathLog10(step)));
   return NormalizeDouble(v, digits);
  }

double CalcLots(double slDistance)
  {
   double tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tv <= 0.0) tv = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
   double ts = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(tv <= 0.0 || ts <= 0.0 || slDistance <= 0.0) return 0.0;

   double riskMoney = AccountInfoDouble(ACCOUNT_BALANCE) * InpRiskPercent / 100.0;
   double lossPerLot = slDistance / ts * tv;
   if(lossPerLot <= 0.0) return 0.0;

   double lots = FloorVolume(riskMoney / lossPerLot);
   double vmin = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double vmax = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   if(lots < vmin) lots = vmin;
   if(lots > vmax) lots = vmax;
   if(InpMaxLots > 0.0 && lots > InpMaxLots) lots = FloorVolume(InpMaxLots);

   // If even the minimum lot risks far more than intended, skip the trade.
   if(lots * lossPerLot > riskMoney * 2.0) return 0.0;
   return lots;
  }

//+------------------------------------------------------------------+
//| Higher-timeframe trend: 1 = up, -1 = down, 0 = none               |
//+------------------------------------------------------------------+
int TrendDirection()
  {
   double f[], s[];
   ArraySetAsSeries(f, true);
   ArraySetAsSeries(s, true);
   if(CopyBuffer(hTrendFast, 0, 1, 3, f) < 3) return 0;
   if(CopyBuffer(hTrendSlow, 0, 1, 1, s) < 1) return 0;
   double c = iClose(_Symbol, InpTrendTF, 1);
   if(c <= 0.0) return 0;

   if(f[0] > s[0] && c > s[0] && f[0] > f[2]) return 1;
   if(f[0] < s[0] && c < s[0] && f[0] < f[2]) return -1;
   return 0;
  }

//+------------------------------------------------------------------+
//| Look for a new entry on the just-closed bar                       |
//+------------------------------------------------------------------+
void TryEntry()
  {
   if(InpUseApp && !SX_CanOpen(_Symbol)) { g_lastInfo = "Waiting for app START / symbol not allowed / max positions"; return; }
   if(HasPosition()) { g_lastInfo = "Trade open"; return; }
   if(!TradingAllowed()) { g_lastInfo = "Trading halted (limit reached)"; return; }
   if(!InSession() || IsFridayCloseTime()) { g_lastInfo = "Outside trading hours"; return; }

   UpdateDailyStats();
   if(g_todayEntries >= InpMaxTradesPerDay) { g_lastInfo = "Max trades per day reached"; return; }
   if(g_consecLosses >= InpMaxConsecLosses) { g_lastInfo = "Paused: losing streak today"; return; }

   int need = MathMax(InpSwingBars, InpPullbackBars) + 4;

   double atr[], adx[], rsi[], ema[];
   ArraySetAsSeries(atr, true); ArraySetAsSeries(adx, true);
   ArraySetAsSeries(rsi, true); ArraySetAsSeries(ema, true);
   if(CopyBuffer(hATR, 0, 0, 3, atr) < 3) return;
   if(CopyBuffer(hADX, 0, 0, 3, adx) < 3) return;
   if(CopyBuffer(hRSI, 0, 0, 3, rsi) < 3) return;
   if(CopyBuffer(hEntryEMA, 0, 0, need, ema) < need) return;

   MqlRates r[];
   ArraySetAsSeries(r, true);
   if(CopyRates(_Symbol, _Period, 0, need, r) < need) return;

   double atr1 = atr[1];
   if(atr1 <= 0.0) return;

   double point  = _Point;
   double spread = (double)SymbolInfoInteger(_Symbol, SYMBOL_SPREAD) * point;
   if(spread > atr1 * InpMaxSpreadATRPct / 100.0) { g_lastInfo = "Spread too high"; return; }
   if(adx[1] < InpADXMin) { g_lastInfo = "Weak trend (ADX)"; return; }

   int dir = TrendDirection();
   if(dir == 0) { g_lastInfo = "No clear higher-timeframe trend"; return; }

   double range = r[1].high - r[1].low;
   double body  = MathAbs(r[1].close - r[1].open);
   if(range <= 0.0 || body < range * InpMinBodyRatio) { g_lastInfo = "Weak signal candle"; return; }

   bool pullback = false;
   for(int k = 2; k <= 1 + InpPullbackBars; k++)
     {
      if(dir == 1  && r[k].low  <= ema[k]) { pullback = true; break; }
      if(dir == -1 && r[k].high >= ema[k]) { pullback = true; break; }
     }
   if(!pullback) { g_lastInfo = "Waiting for pullback"; return; }

   bool buySignal  = (dir == 1  && r[1].close > ema[1] && r[1].close > r[1].open &&
                      r[1].close > r[2].high && rsi[1] >= InpRSIMinBuy && rsi[1] <= InpRSIMaxBuy);
   bool sellSignal = (dir == -1 && r[1].close < ema[1] && r[1].close < r[1].open &&
                      r[1].close < r[2].low  && rsi[1] >= InpRSIMinSell && rsi[1] <= InpRSIMaxSell);

   if(!buySignal && !sellSignal) { g_lastInfo = "Waiting for confirmation"; return; }

   double minStop = (double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * point;
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);

   if(buySignal)
     {
      double swingLow = r[1].low;
      for(int i = 1; i <= InpSwingBars; i++) swingLow = MathMin(swingLow, r[i].low);
      double sl = swingLow - atr1 * InpSLBufferATR;
      double dist = ask - sl;
      if(dist < atr1 * InpMinSLATR) dist = atr1 * InpMinSLATR;
      if(dist > atr1 * InpMaxSLATR) { g_lastInfo = "Stop too wide, skipped"; return; }
      if(dist < minStop * 1.1) dist = minStop * 1.1;
      sl = NormalizeDouble(ask - dist, _Digits);
      double tp = NormalizeDouble(ask + dist * InpRR, _Digits);
      PlaceTrade(ORDER_TYPE_BUY, ask, sl, tp, dist);
     }
   else
     {
      double swingHigh = r[1].high;
      for(int i = 1; i <= InpSwingBars; i++) swingHigh = MathMax(swingHigh, r[i].high);
      double sl = swingHigh + atr1 * InpSLBufferATR;
      double dist = sl - bid;
      if(dist < atr1 * InpMinSLATR) dist = atr1 * InpMinSLATR;
      if(dist > atr1 * InpMaxSLATR) { g_lastInfo = "Stop too wide, skipped"; return; }
      if(dist < minStop * 1.1) dist = minStop * 1.1;
      sl = NormalizeDouble(bid + dist, _Digits);
      double tp = NormalizeDouble(bid - dist * InpRR, _Digits);
      PlaceTrade(ORDER_TYPE_SELL, bid, sl, tp, dist);
     }
  }

//+------------------------------------------------------------------+
void PlaceTrade(ENUM_ORDER_TYPE type, double price, double sl, double tp, double slDistance)
  {
   double lots = CalcLots(slDistance);
   if(InpUseApp && lots > 0.0) lots = SX_CapLots(_Symbol, lots);   // never above the max lot set for this account in the app
   if(lots <= 0.0) { g_lastInfo = "Lot size too risky for balance, skipped"; return; }

   double margin = 0.0;
   if(OrderCalcMargin(type, _Symbol, lots, price, margin))
     {
      if(margin > AccountInfoDouble(ACCOUNT_MARGIN_FREE) * 0.8)
        { g_lastInfo = "Not enough free margin, skipped"; return; }
     }

   bool ok = (type == ORDER_TYPE_BUY)
             ? trade.Buy(lots, _Symbol, 0.0, sl, tp, InpTradeComment)
             : trade.Sell(lots, _Symbol, 0.0, sl, tp, InpTradeComment);

   if(ok && (trade.ResultRetcode() == TRADE_RETCODE_DONE || trade.ResultRetcode() == TRADE_RETCODE_PLACED))
     {
      g_lastInfo = (type == ORDER_TYPE_BUY ? "BUY " : "SELL ") + DoubleToString(lots, 2) + " lots opened";
      Print("SERIES_X_ULTRA_EA: ", g_lastInfo, " ", _Symbol, " SL ", DoubleToString(sl, _Digits), " TP ", DoubleToString(tp, _Digits));
     }
   else
     {
      g_lastInfo = "Order failed: " + IntegerToString((int)trade.ResultRetcode());
      Print("SERIES_X_ULTRA_EA: order failed. Retcode ", trade.ResultRetcode(), " ", trade.ResultRetcodeDescription());
     }
  }

//+------------------------------------------------------------------+
//| Breakeven, partial close and ATR trailing                         |
//+------------------------------------------------------------------+
void PartialClose(ulong ticket, double vol)
  {
   if(!InpUsePartial) return;
   double vmin = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double closeVol = FloorVolume(vol * InpPartialPct / 100.0);
   if(closeVol < vmin || (vol - closeVol) < vmin) return;
   trade.PositionClosePartial(ticket, closeVol);
  }

void ManagePositions()
  {
   double minDist = (double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * _Point;
   double freeze  = (double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_FREEZE_LEVEL) * _Point;
   if(freeze > minDist) minDist = freeze;

   double atr = 0.0;
   if(InpUseTrailing)
     {
      double a[];
      ArraySetAsSeries(a, true);
      if(CopyBuffer(hATR, 0, 1, 1, a) == 1) atr = a[0];
     }

   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;

      long   type = PositionGetInteger(POSITION_TYPE);
      double open = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl   = PositionGetDouble(POSITION_SL);
      double tp   = PositionGetDouble(POSITION_TP);
      double vol  = PositionGetDouble(POSITION_VOLUME);
      if(sl <= 0.0) continue;

      double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
      double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);

      if(type == POSITION_TYPE_BUY)
        {
         bool beDone = (sl >= open);
         if(!beDone)
           {
            double risk = open - sl;
            if(risk <= 0.0) continue;
            if(InpUseBreakeven && bid >= open + risk * InpBETriggerR)
              {
               double newSL = NormalizeDouble(open + risk * InpBELockR, _Digits);
               if(newSL > sl && (bid - newSL) >= minDist)
                 {
                  if(trade.PositionModify(ticket, newSL, tp))
                     PartialClose(ticket, vol);
                 }
              }
           }
         else if(InpUseTrailing && atr > 0.0)
           {
            double newSL = NormalizeDouble(bid - atr * InpTrailATRMult, _Digits);
            if(newSL > sl + _Point * 2 && newSL > open && (bid - newSL) >= minDist)
               trade.PositionModify(ticket, newSL, tp);
           }
        }
      else if(type == POSITION_TYPE_SELL)
        {
         bool beDone = (sl <= open);
         if(!beDone)
           {
            double risk = sl - open;
            if(risk <= 0.0) continue;
            if(InpUseBreakeven && ask <= open - risk * InpBETriggerR)
              {
               double newSL = NormalizeDouble(open - risk * InpBELockR, _Digits);
               if(newSL < sl && (newSL - ask) >= minDist)
                 {
                  if(trade.PositionModify(ticket, newSL, tp))
                     PartialClose(ticket, vol);
                 }
              }
           }
         else if(InpUseTrailing && atr > 0.0)
           {
            double newSL = NormalizeDouble(ask + atr * InpTrailATRMult, _Digits);
            if(newSL < sl - _Point * 2 && newSL < open && (newSL - ask) >= minDist)
               trade.PositionModify(ticket, newSL, tp);
           }
        }
     }
  }

//+------------------------------------------------------------------+
//| Small on-chart status panel                                       |
//+------------------------------------------------------------------+
void UpdatePanel()
  {
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dd = (g_peak > 0.0) ? (g_peak - eq) / g_peak * 100.0 : 0.0;
   string s = "SERIES_X_ULTRA_EA  |  " + _Symbol + "  " + EnumToString((ENUM_TIMEFRAMES)_Period) + "\n";
   s += "Status: " + g_lastInfo + "\n";
   if(InpUseApp) s += SX_Status() + "\n";
   s += "Today P/L: " + DoubleToString(g_todayPnl, 2) + "   Trades today: " + IntegerToString(g_todayEntries) +
        "   Loss streak: " + IntegerToString(g_consecLosses) + "\n";
   s += "Drawdown from peak: " + DoubleToString(dd, 2) + "% (limit " + DoubleToString(InpMaxDrawdownPct, 1) + "%)\n";
   if(!TradingAllowed()) s += "*** TRADING HALTED BY RISK LIMIT ***\n";
   Comment(s);
  }
//+------------------------------------------------------------------+
