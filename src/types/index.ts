export enum TransportType {
  TRAIN = 'TRAIN',
  BUS = 'BUS',
  FERRY = 'FERRY',
  SCENIC = 'SCENIC',
}

export enum SegmentStatus {
  PENDING = 'PENDING',
  LOCKED = 'LOCKED',
  LOCK_EXPIRED = 'LOCK_EXPIRED',
  PAID = 'PAID',
  ISSUING = 'ISSUING',
  ISSUED = 'ISSUED',
  ISSUE_FAILED = 'ISSUE_FAILED',
  CHANGING = 'CHANGING',
  CHANGED = 'CHANGED',
  REFUNDING = 'REFUNDING',
  REFUNDED = 'REFUNDED',
  REFUND_FAILED = 'REFUND_FAILED',
  CANCELLED = 'CANCELLED',
  USED = 'USED',
  DELAYED = 'DELAYED',
}

export enum OrderStatus {
  CREATED = 'CREATED',
  SEGMENTS_LOCKED = 'SEGMENTS_LOCKED',
  LOCK_PARTIAL_FAILED = 'LOCK_PARTIAL_FAILED',
  LOCK_ALL_FAILED = 'LOCK_ALL_FAILED',
  PAID = 'PAID',
  ISSUING = 'ISSUING',
  PARTIAL_ISSUED = 'PARTIAL_ISSUED',
  ALL_ISSUED = 'ALL_ISSUED',
  PARTIAL_ISSUE_FAILED = 'PARTIAL_ISSUE_FAILED',
  CHANGING = 'CHANGING',
  CHANGED = 'CHANGED',
  REFUNDING = 'REFUNDING',
  PARTIAL_REFUNDED = 'PARTIAL_REFUNDED',
  ALL_REFUNDED = 'ALL_REFUNDED',
  COMPLETED = 'COMPLETED',
  ABNORMAL = 'ABNORMAL',
}

export enum SeatClass {
  ECONOMY = 'ECONOMY',
  BUSINESS = 'BUSINESS',
  FIRST = 'FIRST',
  STANDARD = 'STANDARD',
  VIP = 'VIP',
}

export enum CabinClass {
  ECONOMY = 'ECONOMY',
  BUSINESS = 'BUSINESS',
  FIRST = 'FIRST',
  DELUXE = 'DELUXE',
}

export enum TicketType {
  ADULT = 'ADULT',
  CHILD = 'CHILD',
  SENIOR = 'SENIOR',
  STUDENT = 'STUDENT',
}

export enum RefundReason {
  USER_INITIATED = 'USER_INITIATED',
  OPERATOR_DELAY = 'OPERATOR_DELAY',
  OPERATOR_CANCELLED = 'OPERATOR_CANCELLED',
  SYSTEM_ERROR = 'SYSTEM_ERROR',
  CONNECTION_MISSED = 'CONNECTION_MISSED',
}

export enum ChangeType {
  TIME_CHANGE = 'TIME_CHANGE',
  CLASS_UPGRADE = 'CLASS_UPGRADE',
  CLASS_DOWNGRADE = 'CLASS_DOWNGRADE',
  ROUTE_CHANGE = 'ROUTE_CHANGE',
}

export interface Location {
  code: string;
  name: string;
  lat?: number;
  lng?: number;
  type?: 'STATION' | 'PORT' | 'STOP' | 'GATE' | 'SCENIC_ENTRANCE';
}

export interface Passenger {
  id: string;
  name: string;
  idType: 'ID_CARD' | 'PASSPORT' | 'OTHER';
  idNumber: string;
  phone?: string;
  ticketType: TicketType;
}

export interface SegmentRoute {
  routeId: string;
  transportType: TransportType;
  operatorCode: string;
  operatorName: string;
  departure: Location;
  arrival: Location;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  distanceKm?: number;
  vehicleNo?: string;
  routeNo?: string;
}

export interface InventoryItem {
  routeId: string;
  transportType: TransportType;
  classCode: SeatClass | CabinClass | string;
  className: string;
  totalQuota: number;
  availableQuota: number;
  lockedQuota: number;
  price: number;
  originalPrice: number;
  lastUpdated: string;
}

export interface SegmentLock {
  lockId: string;
  orderId: string;
  segmentId: string;
  routeId: string;
  transportType: TransportType;
  classCode: string;
  quantity: number;
  lockedAt: string;
  expiresAt: string;
  status: 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'CONFIRMED';
  operatorCode: string;
  operatorLockRef?: string;
}

export interface SegmentTicket {
  ticketId: string;
  segmentId: string;
  orderId: string;
  passengerId: string;
  transportType: TransportType;
  routeId: string;
  operatorCode: string;
  operatorTicketNo?: string;
  seatNo?: string;
  cabinNo?: string;
  boardingGate?: string;
  qrCode?: string;
  qrCodeData?: string;
  status: SegmentStatus;
  issuedAt?: string;
  checkedInAt?: string;
  usedAt?: string;
  refundedAt?: string;
}

export interface ItinerarySegment {
  segmentId: string;
  orderId: string;
  segmentIndex: number;
  transportType: TransportType;
  route: SegmentRoute;
  classCode: SeatClass | CabinClass | string;
  className: string;
  passengers: Passenger[];
  unitPrice: number;
  subtotal: number;
  discountAmount: number;
  finalAmount: number;
  lock?: SegmentLock;
  tickets: SegmentTicket[];
  status: SegmentStatus;
  statusHistory: Array<{ status: SegmentStatus; time: string; remark?: string }>;
  transferInfo?: {
    nextSegmentId?: string;
    prevSegmentId?: string;
    transferMinutes: number;
    transferLocation?: Location;
    transferType: 'WALK' | 'SHUTTLE' | 'SELF';
  };
  changeLog?: Array<{
    changeId: string;
    changeType: ChangeType;
    originalValue: any;
    newValue: any;
    changedAt: string;
    fee: number;
  }>;
  refundInfo?: {
    refundAmount: number;
    refundFee: number;
    refundReason: RefundReason;
    refundedAt: string;
  };
}

export interface DiscountPackage {
  packageId: string;
  name: string;
  description: string;
  applicableTransportTypes: TransportType[];
  minSegments: number;
  maxSegments?: number;
  discountType: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'SEGMENT_FREE';
  discountValue: number;
  freeSegmentIndex?: number;
  priority: number;
  validFrom: string;
  validTo: string;
}

export interface PricingBreakdown {
  segmentId: string;
  basePrice: number;
  passengerCount: number;
  passengerTypeBreakdown: Array<{ type: TicketType; count: number; unitPrice: number; subtotal: number }>;
  subtotal: number;
  appliedDiscounts: Array<{ packageId: string; name: string; amount: number }>;
  discountAmount: number;
  finalAmount: number;
}

export interface OrderPricing {
  orderId: string;
  totalBasePrice: number;
  totalDiscountAmount: number;
  totalFinalAmount: number;
  appliedPackages: DiscountPackage[];
  segmentBreakdown: PricingBreakdown[];
  currency: string;
}

export interface CombinedOrder {
  orderId: string;
  orderNo: string;
  userId: string;
  contactName: string;
  contactPhone: string;
  passengers: Passenger[];
  segments: ItinerarySegment[];
  pricing: OrderPricing;
  status: OrderStatus;
  statusHistory: Array<{ status: OrderStatus; time: string; remark?: string }>;
  paymentInfo?: {
    paymentId: string;
    paymentMethod: string;
    paidAmount: number;
    paidAt: string;
    transactionNo: string;
  };
  qrCodes: {
    wholeOrderQr?: string;
    wholeOrderQrData?: string;
    wholeOrderVerifyToken?: string;
    [ticketId: string]: any;
  };
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  remark?: string;
}

export interface IssueResult {
  success: boolean;
  ticketId: string;
  operatorTicketNo?: string;
  seatNo?: string;
  cabinNo?: string;
  gateNo?: string;
  qrCode?: string;
  qrCodeData?: string;
  errorCode?: string;
  errorMessage?: string;
  idempotent: boolean;
  issuedAt?: string;
}

export interface QueryRoutesParams {
  transportType: TransportType;
  departureCode: string;
  arrivalCode: string;
  date: string;
}

export interface RefundResult {
  success: boolean;
  refundAmount: number;
  refundFee: number;
  operatorRefundNo?: string;
  errorCode?: string;
  errorMessage?: string;
  refundedAt?: string;
}

export interface ChangeResult {
  success: boolean;
  changeId: string;
  originalRouteId?: string;
  newRouteId?: string;
  priceDifference: number;
  changeFee: number;
  operatorChangeNo?: string;
  newSeatNo?: string;
  errorCode?: string;
  errorMessage?: string;
  changedAt?: string;
}

export interface CheckInResult {
  success: boolean;
  ticketId: string;
  checkedInAt: string;
  gateNo?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface ReconnectionSuggestion {
  originalSegmentId: string;
  reason: string;
  delayMinutes?: number;
  suggestions: Array<{
    suggestionId: string;
    alternativeRouteId: string;
    transportType: TransportType;
    departure: Location;
    arrival: Location;
    departureTime: string;
    arrivalTime: string;
    transferMinutes: number;
    priceDifference: number;
    classCode: string;
    availableQuota: number;
    affectedSegmentIds: string[];
    isGuaranteedConnection: boolean;
  }>;
}

export interface SettlementRecord {
  settlementId: string;
  settlementDate: string;
  operatorCode: string;
  orderId: string;
  orderNo: string;
  segmentId: string;
  ticketId: string;
  transportType: TransportType;
  grossAmount: number;
  commissionRate: number;
  commissionAmount: number;
  settlementAmount: number;
  currency: string;
  status: 'PENDING' | 'SETTLED' | 'DISPUTED';
  ticketStatus: SegmentStatus;
  createdAt: string;
  settledAt?: string;
}

export interface ReconciliationSummary {
  periodStart: string;
  periodEnd: string;
  operatorBreakdown: Array<{
    operatorCode: string;
    operatorName: string;
    ticketCount: number;
    totalGross: number;
    totalCommission: number;
    totalSettlement: number;
    settledCount: number;
    disputedCount: number;
  }>;
  totalGross: number;
  totalCommission: number;
  totalSettlement: number;
  currency: string;
  generatedAt: string;
}
