import {
  ItinerarySegment,
  DiscountPackage,
  OrderPricing,
  PricingBreakdown,
  TicketType,
  Passenger,
  TransportType,
  SegmentRoute,
} from '../types';
import { generateId, getCurrentTime, logger } from '../utils';

export class PricingEngine {
  private discountPackages: Map<string, DiscountPackage> = new Map();
  private passengerDiscountRate: Record<TicketType, number> = {
    [TicketType.ADULT]: 1.0,
    [TicketType.CHILD]: 0.5,
    [TicketType.SENIOR]: 0.75,
    [TicketType.STUDENT]: 0.75,
  };

  constructor() {
    this.initDefaultPackages();
  }

  private initDefaultPackages(): void {
    const now = Date.now();
    const oneYear = 365 * 24 * 60 * 60 * 1000;
    const validFrom = new Date(now - oneYear).toISOString();
    const validTo = new Date(now + oneYear).toISOString();

    const packages: DiscountPackage[] = [
      {
        packageId: 'PKG_ROUND_TRIP_10',
        name: '往返优惠',
        description: '行程中包含同线路往返段，立减10%',
        applicableTransportTypes: [TransportType.TRAIN, TransportType.BUS, TransportType.FERRY],
        minSegments: 2,
        discountType: 'PERCENTAGE',
        discountValue: 0.1,
        priority: 100,
        validFrom,
        validTo,
      },
      {
        packageId: 'PKG_3PLUS_85',
        name: '三段及以上八五折',
        description: '购买3段及以上联运票，享八五折优惠',
        applicableTransportTypes: [],
        minSegments: 3,
        discountType: 'PERCENTAGE',
        discountValue: 0.15,
        priority: 90,
        validFrom,
        validTo,
      },
      {
        packageId: 'PKG_4PLUS_FREE_LAST',
        name: '四段免最后一段',
        description: '购买4段及以上联运票，最便宜的一段免单',
        applicableTransportTypes: [],
        minSegments: 4,
        discountType: 'SEGMENT_FREE',
        discountValue: 0,
        priority: 95,
        validFrom,
        validTo,
      },
      {
        packageId: 'PKG_SCENIC_COMBO',
        name: '含景区联票立减',
        description: '交通+景区联票，景区段立减30元',
        applicableTransportTypes: [TransportType.SCENIC],
        minSegments: 2,
        discountType: 'FIXED_AMOUNT',
        discountValue: 30,
        priority: 80,
        validFrom,
        validTo,
      },
      {
        packageId: 'PKG_FERRY_BUNDLE',
        name: '含轮渡组合优惠',
        description: '行程含轮渡段，轮渡段享九折',
        applicableTransportTypes: [TransportType.FERRY],
        minSegments: 2,
        discountType: 'PERCENTAGE',
        discountValue: 0.1,
        priority: 70,
        validFrom,
        validTo,
      },
    ];

    for (const pkg of packages) {
      this.discountPackages.set(pkg.packageId, pkg);
    }
    logger.info(`票价引擎初始化完成，共加载 ${packages.length} 个折扣套餐`);
  }

  registerPackage(pkg: DiscountPackage): void {
    this.discountPackages.set(pkg.packageId, pkg);
    logger.info(`注册折扣套餐: ${pkg.packageId} - ${pkg.name}`);
  }

  unregisterPackage(packageId: string): boolean {
    return this.discountPackages.delete(packageId);
  }

  getAllPackages(): DiscountPackage[] {
    return Array.from(this.discountPackages.values()).sort((a, b) => b.priority - a.priority);
  }

  calculatePricing(
    orderId: string,
    segments: ItinerarySegment[]
  ): OrderPricing {
    logger.info(`开始计算订单 ${orderId} 的票价，共 ${segments.length} 段`);
    const now = new Date();
    const activePackages = this.getAllPackages().filter(
      (pkg) =>
        new Date(pkg.validFrom) <= now && now <= new Date(pkg.validTo)
    );

    const segmentBreakdowns: PricingBreakdown[] = [];
    const appliedPackages = new Set<DiscountPackage>();

    for (const segment of segments) {
      const breakdown = this.calculateSegmentBreakdown(segment);
      segmentBreakdowns.push(breakdown);
    }

    for (const pkg of activePackages) {
      const applied = this.applyPackageToSegments(pkg, segments, segmentBreakdowns);
      if (applied) {
        appliedPackages.add(pkg);
      }
    }

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const breakdown = segmentBreakdowns[i];
      segment.discountAmount = breakdown.discountAmount;
      segment.finalAmount = breakdown.finalAmount;
    }

    const totalBasePrice = segmentBreakdowns.reduce((sum, b) => sum + b.basePrice, 0);
    const totalDiscountAmount = segmentBreakdowns.reduce((sum, b) => sum + b.discountAmount, 0);
    const totalFinalAmount = segmentBreakdowns.reduce((sum, b) => sum + b.finalAmount, 0);

    const pricing: OrderPricing = {
      orderId,
      totalBasePrice: Math.round(totalBasePrice * 100) / 100,
      totalDiscountAmount: Math.round(totalDiscountAmount * 100) / 100,
      totalFinalAmount: Math.round(totalFinalAmount * 100) / 100,
      appliedPackages: Array.from(appliedPackages),
      segmentBreakdown: segmentBreakdowns,
      currency: 'CNY',
    };

    logger.info(
      `订单 ${orderId} 票价计算完成，原价: ¥${pricing.totalBasePrice.toFixed(2)}，优惠: ¥${pricing.totalDiscountAmount.toFixed(2)}，实付: ¥${pricing.totalFinalAmount.toFixed(2)}，应用套餐: ${pricing.appliedPackages.length} 个`
    );

    return pricing;
  }

  private calculateSegmentBreakdown(segment: ItinerarySegment): PricingBreakdown {
    const baseUnitPrice = segment.unitPrice;
    const passengerTypeBreakdown = this.calculatePassengerTypeBreakdown(
      segment.passengers,
      baseUnitPrice
    );
    const subtotal = passengerTypeBreakdown.reduce((sum, b) => sum + b.subtotal, 0);

    return {
      segmentId: segment.segmentId,
      basePrice: Math.round(baseUnitPrice * segment.passengers.length * 100) / 100,
      passengerCount: segment.passengers.length,
      passengerTypeBreakdown,
      subtotal: Math.round(subtotal * 100) / 100,
      appliedDiscounts: [],
      discountAmount: 0,
      finalAmount: Math.round(subtotal * 100) / 100,
    };
  }

  private calculatePassengerTypeBreakdown(
    passengers: Passenger[],
    baseUnitPrice: number
  ): PricingBreakdown['passengerTypeBreakdown'] {
    const typeMap = new Map<TicketType, Passenger[]>();

    for (const p of passengers) {
      if (!typeMap.has(p.ticketType)) {
        typeMap.set(p.ticketType, []);
      }
      typeMap.get(p.ticketType)!.push(p);
    }

    const breakdown: PricingBreakdown['passengerTypeBreakdown'] = [];
    for (const [type, list] of typeMap.entries()) {
      const rate = this.passengerDiscountRate[type] || 1.0;
      const unitPrice = Math.round(baseUnitPrice * rate * 100) / 100;
      breakdown.push({
        type,
        count: list.length,
        unitPrice,
        subtotal: Math.round(unitPrice * list.length * 100) / 100,
      });
    }

    return breakdown;
  }

  private applyPackageToSegments(
    pkg: DiscountPackage,
    segments: ItinerarySegment[],
    breakdowns: PricingBreakdown[]
  ): boolean {
    if (segments.length < pkg.minSegments) return false;
    if (pkg.maxSegments && segments.length > pkg.maxSegments) return false;

    const applicableIndices: number[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (
        pkg.applicableTransportTypes.length === 0 ||
        pkg.applicableTransportTypes.includes(seg.transportType)
      ) {
        applicableIndices.push(i);
      }
    }

    if (applicableIndices.length === 0) return false;
    if (pkg.minSegments && applicableIndices.length < pkg.minSegments) return false;

    if (pkg.discountType === 'PERCENTAGE') {
      for (const idx of applicableIndices) {
        const bd = breakdowns[idx];
        const discount = Math.round(bd.subtotal * pkg.discountValue * 100) / 100;
        bd.appliedDiscounts.push({
          packageId: pkg.packageId,
          name: pkg.name,
          amount: discount,
        });
        bd.discountAmount = Math.round((bd.discountAmount + discount) * 100) / 100;
        bd.finalAmount = Math.round((bd.subtotal - bd.discountAmount) * 100) / 100;
      }
      return true;
    }

    if (pkg.discountType === 'FIXED_AMOUNT') {
      for (const idx of applicableIndices) {
        const bd = breakdowns[idx];
        const discount = Math.min(pkg.discountValue, bd.subtotal);
        bd.appliedDiscounts.push({
          packageId: pkg.packageId,
          name: pkg.name,
          amount: discount,
        });
        bd.discountAmount = Math.round((bd.discountAmount + discount) * 100) / 100;
        bd.finalAmount = Math.round((bd.subtotal - bd.discountAmount) * 100) / 100;
      }
      return true;
    }

    if (pkg.discountType === 'SEGMENT_FREE') {
      const sortedApplicable = [...applicableIndices].sort(
        (a, b) => breakdowns[a].subtotal - breakdowns[b].subtotal
      );
      const freeIdx = sortedApplicable[0];
      const bd = breakdowns[freeIdx];
      bd.appliedDiscounts.push({
        packageId: pkg.packageId,
        name: pkg.name,
        amount: bd.finalAmount,
      });
      bd.discountAmount = bd.subtotal;
      bd.finalAmount = 0;
      return true;
    }

    return false;
  }

  calculateRefund(
    segment: ItinerarySegment,
    refundReason: string,
    hoursBeforeDeparture: number
  ): { refundAmount: number; refundFee: number; refundRate: number } {
    let refundRate = 1.0;

    if (hoursBeforeDeparture >= 48) {
      refundRate = 0.95;
    } else if (hoursBeforeDeparture >= 24) {
      refundRate = 0.9;
    } else if (hoursBeforeDeparture >= 12) {
      refundRate = 0.8;
    } else if (hoursBeforeDeparture >= 2) {
      refundRate = 0.6;
    } else {
      refundRate = 0.3;
    }

    if (
      refundReason === 'OPERATOR_DELAY' ||
      refundReason === 'OPERATOR_CANCELLED' ||
      refundReason === 'CONNECTION_MISSED'
    ) {
      refundRate = 1.0;
    }

    const refundFee = Math.round(segment.finalAmount * (1 - refundRate) * 100) / 100;
    const refundAmount = Math.round((segment.finalAmount - refundFee) * 100) / 100;

    return { refundAmount, refundFee, refundRate };
  }

  calculateChangeFee(
    originalSegment: ItinerarySegment,
    newRoute: SegmentRoute,
    newClassPrice: number
  ): { priceDifference: number; changeFee: number; totalPayable: number } {
    const passengerCount = originalSegment.passengers.length;
    const originalTotal = originalSegment.finalAmount;
    const newTotal = Math.round(newClassPrice * passengerCount * 100) / 100;
    const priceDifference = Math.round((newTotal - originalTotal) * 100) / 100;

    let changeFee = 20 * passengerCount;
    if (priceDifference > 0) {
      changeFee = Math.min(changeFee, Math.round(priceDifference * 0.1 * 100) / 100);
    }

    const totalPayable = Math.round((priceDifference + changeFee) * 100) / 100;

    return { priceDifference, changeFee, totalPayable };
  }

  getPassengerDiscountRate(type: TicketType): number {
    return this.passengerDiscountRate[type] || 1.0;
  }
}

export const pricingEngine = new PricingEngine();
