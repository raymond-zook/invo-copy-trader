export type TradingMode = 'paper' | 'live';

export interface AssetMeta {
  name: string;
  index: number;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
}

export interface ExchangePosition {
  coin: string;
  szi: number;               // signed size: >0 long, <0 short
  entryPx: number | null;
  leverage: number | null;
  leverageType: 'isolated' | 'cross' | null;
  unrealizedPnl: number;
  liquidationPx: number | null;
  marginUsed: number;
  positionValue: number;
}

export interface AccountState {
  equity: number;            // accountValue
  available: number;         // withdrawable
  marginUsed: number;
  totalNotional: number;
  positions: ExchangePosition[];
  fetchedAt: Date;
}

export interface OrderRequest {
  coin: string;
  isBuy: boolean;
  size: string;              // already rounded to szDecimals
  limitPx: string;           // already a valid tick
  reduceOnly: boolean;
  tif: 'Ioc' | 'Gtc';
  cloid: string;             // 0x + 32 hex, persisted before submission
  /** Attach Invo's builder fee (if one is configured). Tied to the "report copies to Invo" setting; default true. */
  builderFee?: boolean;
}

export type OrderOutcome = 'filled' | 'partially_filled' | 'resting' | 'rejected' | 'unknown';

export interface OrderResult {
  outcome: OrderOutcome;
  filledSize: number;
  avgPx: number | null;
  oid: string | null;
  error: string | null;
  /** true when the request may or may not have reached the exchange (timeout, network) */
  ambiguous: boolean;
  raw: unknown;
  /** Live only: the exact order action signed and sent, and its nonce (also set when the outcome is ambiguous). */
  sent?: { action: unknown; nonce: number };
}

export interface OrderStatus {
  found: boolean;
  state: 'open' | 'filled' | 'canceled' | 'rejected' | 'other' | 'not_found';
  origSize: number | null;
  filledSize: number;
  avgPx: number | null;
  oid: string | null;
  raw: unknown;
}

export interface Fill {
  coin: string;
  side: 'buy' | 'sell';
  size: number;
  price: number;
  fee: number;
  closedPnl: number;
  oid: string;
  tid: string;
  time: Date;
  raw: unknown;
}

/** Everything the copy engine needs from an exchange. Implemented by live HL and by paper trading. */
export interface ExchangeAdapter {
  readonly mode: TradingMode;
  getMeta(force?: boolean): Promise<AssetMeta[]>;
  getAsset(coin: string): Promise<AssetMeta>;
  getMids(): Promise<Record<string, number>>;
  getAccount(): Promise<AccountState>;
  setLeverage(coin: string, leverage: number, isolated: boolean): Promise<void>;
  placeOrder(req: OrderRequest): Promise<OrderResult>;
  queryOrderByCloid(cloid: string): Promise<OrderStatus>;
  fillsForOrder(oid: string, sinceMs: number): Promise<Fill[]>;
  cancelByCloid(coin: string, cloid: string): Promise<void>;
}
