import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  TransportType,
  SegmentRoute,
  Location,
  ItinerarySegment,
  Passenger,
  SegmentStatus,
  TicketType,
  SeatClass,
  CabinClass,
  QueryRoutesParams,
  InventoryItem,
} from '../types';
import { generateId, diffMinutes, logger, calculateTransferMinutes, getCurrentTime } from '../utils';

export interface SegmentPlanRequest {
  transportType: TransportType;
  departureCode: string;
  arrivalCode: string;
  date: string;
  preferredClass?: SeatClass | CabinClass | string;
  passengerCount?: number;
  passengers?: Passenger[];
  minTransferMinutes?: number;
}

export interface PlanItineraryRequest {
  segments: SegmentPlanRequest[];
  passengers: Passenger[];
  minTransferMinutes?: number;
  maxTotalDurationMinutes?: number;
}

export interface PlannedItinerary {
  planId: string;
  totalDurationMinutes: number;
  totalTransferMinutes: number;
  segments: ItinerarySegment[];
  warnings: string[];
  validationErrors: string[];
  isViable: boolean;
  estimatedTotalPrice: number;
}

export interface TransferValidationResult {
  prevSegmentId: string;
  nextSegmentId: string;
  transferMinutes: number;
  requiredMinutes: number;
  isSufficient: boolean;
  sameLocation: boolean;
  reason: string;
  suggestion?: string;
}

export class ItineraryPlanner {
  private readonly DEFAULT_MIN_TRANSFER_MINUTES: Record<TransportType, number> = {
    [TransportType.TRAIN]: 30,
    [TransportType.BUS]: 20,
    [TransportType.FERRY]: 45,
    [TransportType.SCENIC]: 15,
  };

  private readonly CROSS_TYPE_TRANSFER_EXTRA = 15;

  async planItinerary(request: PlanItineraryRequest): Promise<PlannedItinerary> {
    logger.info(`开始编排多段联运行程，共 ${request.segments.length} 段`);
    const warnings: string[] = [];
    const validationErrors: string[] = [];
    const segments: ItinerarySegment[] = [];
    const minTransferBase = request.minTransferMinutes;

    for (let i = 0; i < request.segments.length; i++) {
      const segReq = request.segments[i];
      const routes = await this.findAvailableRoutes(segReq);

      if (routes.length === 0) {
        validationErrors.push(
          `第${i + 1}段(${segReq.transportType}): 未找到 ${segReq.departureCode} → ${segReq.arrivalCode} 在 ${segReq.date} 的可用线路`
        );
        continue;
      }

      let selectedRoute = routes[0];
      let selectedInventory = selectedRoute.inventoryItems?.[0];

      if (i > 0) {
        const prevSeg = segments[i - 1];
        if (prevSeg) {
          const validRoutes = routes.filter((r) => {
            const transferMin = calculateTransferMinutes(prevSeg.route.arrivalTime, r.route.departureTime);
            const requiredMin = this.getRequiredTransferMinutes(
              prevSeg.route.transportType,
              r.route.transportType,
              prevSeg.route.arrival,
              r.route.departure,
              minTransferBase
            );
            return transferMin >= requiredMin;
          });

          if (validRoutes.length > 0) {
            selectedRoute = validRoutes[0];
            selectedInventory = selectedRoute.inventoryItems?.[0];
          } else {
            const bestRoute = routes.reduce((best, curr) => {
              const bestTransfer = calculateTransferMinutes(prevSeg.route.arrivalTime, best.route.departureTime);
              const currTransfer = calculateTransferMinutes(prevSeg.route.arrivalTime, curr.route.departureTime);
              return currTransfer > bestTransfer ? curr : best;
            }, routes[0]);
            warnings.push(
              `第${i}段到第${i + 1}段换乘时间不足，建议调整时段或线路`
            );
            selectedRoute = bestRoute;
            selectedInventory = selectedRoute.inventoryItems?.[0];
          }
        }
      }

      const segmentIndex = i;
      const segmentId = generateId('SEG');
      const passengers = segReq.passengers || request.passengers;
      const passengerCount = passengers.length || segReq.passengerCount || 1;

      const inventory = selectedInventory || {
        classCode: segReq.preferredClass || SeatClass.ECONOMY,
        className: '标准',
        price: 100,
      } as InventoryItem;

      const unitPrice = inventory.price || 100;
      const subtotal = unitPrice * passengerCount;

      const segment: ItinerarySegment = {
        segmentId,
        orderId: '',
        segmentIndex,
        transportType: selectedRoute.route.transportType,
        route: selectedRoute.route,
        classCode: inventory.classCode,
        className: inventory.className,
        passengers,
        unitPrice,
        subtotal,
        discountAmount: 0,
        finalAmount: subtotal,
        tickets: [],
        status: SegmentStatus.PENDING,
        statusHistory: [
          {
            status: SegmentStatus.PENDING,
            time: getCurrentTime(),
            remark: '行程规划阶段',
          },
        ],
      };

      if (i > 0) {
        const prevSeg = segments[i - 1];
        const transferMinutes = calculateTransferMinutes(
          prevSeg.route.arrivalTime,
          segment.route.departureTime
        );
        const requiredMinutes = this.getRequiredTransferMinutes(
          prevSeg.route.transportType,
          segment.route.transportType,
          prevSeg.route.arrival,
          segment.route.departure,
          minTransferBase
        );

        prevSeg.transferInfo = {
          ...(prevSeg.transferInfo || {}),
          nextSegmentId: segmentId,
          transferMinutes: prevSeg.transferInfo?.transferMinutes ?? transferMinutes,
          transferType: prevSeg.transferInfo?.transferType ?? this.getTransferType(prevSeg.route.arrival, segment.route.departure),
          transferLocation: prevSeg.transferInfo?.transferLocation ?? segment.route.departure,
        };

        segment.transferInfo = {
          prevSegmentId: prevSeg.segmentId,
          transferMinutes,
          transferLocation: segment.route.departure,
          transferType: this.getTransferType(prevSeg.route.arrival, segment.route.departure),
        };

        if (transferMinutes < requiredMinutes) {
          validationErrors.push(
            `第${i}段→第${i + 1}段: 换乘时间仅${transferMinutes}分钟，至少需要${requiredMinutes}分钟`
          );
        }
      }

      segments.push(segment);
    }

    let totalDuration = 0;
    let totalTransfer = 0;
    let estimatedPrice = 0;

    if (segments.length > 0) {
      const firstDep = segments[0].route.departureTime;
      const lastArr = segments[segments.length - 1].route.arrivalTime;
      totalDuration = diffMinutes(firstDep, lastArr);

      totalTransfer = segments.reduce((sum, s) => {
        return sum + (s.transferInfo?.transferMinutes || 0);
      }, 0);

      estimatedPrice = segments.reduce((sum, s) => sum + s.finalAmount, 0);
    }

    if (
      request.maxTotalDurationMinutes &&
      totalDuration > request.maxTotalDurationMinutes
    ) {
      warnings.push(`总行程时长 ${totalDuration} 分钟超过最大限制 ${request.maxTotalDurationMinutes} 分钟`);
    }

    const isViable = validationErrors.length === 0 && segments.length === request.segments.length;

    const plan: PlannedItinerary = {
      planId: generateId('PLAN'),
      totalDurationMinutes: totalDuration,
      totalTransferMinutes: totalTransfer,
      segments,
      warnings,
      validationErrors,
      isViable,
      estimatedTotalPrice: estimatedPrice,
    };

    logger.info(
      `行程编排完成，可行性: ${isViable}，段数: ${segments.length}/${request.segments.length}，总时长: ${totalDuration}分钟，预估价格: ¥${estimatedPrice.toFixed(2)}`
    );

    return plan;
  }

  private async findAvailableRoutes(
    segReq: SegmentPlanRequest
  ): Promise<Array<{ route: SegmentRoute; inventoryItems: InventoryItem[] }>> {
    const adapters = adapterRegistry.getAdaptersByType(segReq.transportType);
    const results: Array<{ route: SegmentRoute; inventoryItems: InventoryItem[] }> = [];
    const params: QueryRoutesParams = {
      transportType: segReq.transportType,
      departureCode: segReq.departureCode,
      arrivalCode: segReq.arrivalCode,
      date: segReq.date,
    };

    for (const adapter of adapters) {
      const routes = await adapter.queryRoutes(params);
      for (const rawRoute of routes) {
        const route = {
          ...rawRoute,
          operatorCode: rawRoute.operatorCode || adapter.operatorCode,
          operatorName: rawRoute.operatorName || adapter.operatorName,
        };
        const inventory = await adapter.queryInventory({ routeId: route.routeId });
        const filteredInventory = segReq.preferredClass
          ? inventory.filter((i) => i.classCode === segReq.preferredClass)
          : inventory.filter((i) => i.availableQuota >= (segReq.passengerCount || 1));

        const finalInventory = filteredInventory.length > 0 ? filteredInventory : inventory;

        if (finalInventory.length > 0) {
          results.push({ route, inventoryItems: finalInventory });
        }
      }
    }

    results.sort((a, b) => {
      const timeDiff = new Date(a.route.departureTime).getTime() - new Date(b.route.departureTime).getTime();
      if (timeDiff !== 0) return timeDiff;
      const priceA = a.inventoryItems[0]?.price || 0;
      const priceB = b.inventoryItems[0]?.price || 0;
      return priceA - priceB;
    });

    return results;
  }

  validateTransfers(
    segments: ItinerarySegment[],
    globalMinTransferMinutes?: number
  ): TransferValidationResult[] {
    const results: TransferValidationResult[] = [];

    for (let i = 1; i < segments.length; i++) {
      const prev = segments[i - 1];
      const curr = segments[i];
      const transferMinutes = curr.transferInfo?.transferMinutes || 0;
      const requiredMinutes = this.getRequiredTransferMinutes(
        prev.transportType,
        curr.transportType,
        prev.route.arrival,
        curr.route.departure,
        globalMinTransferMinutes
      );
      const sameLocation = prev.route.arrival.code === curr.route.departure.code;

      let reason = '换乘时间充足';
      let suggestion: string | undefined;

      if (!sameLocation) {
        reason = `到达站 ${prev.route.arrival.name} 与出发站 ${curr.route.departure.name} 不在同一位置`;
        suggestion = '建议预留额外交通时间或选择同站换乘方案';
      } else if (transferMinutes < requiredMinutes) {
        reason = `换乘时间 ${transferMinutes} 分钟低于要求的 ${requiredMinutes} 分钟`;
        suggestion = `建议选择更晚的 ${curr.route.transportType} 班次以增加换乘时间`;
      }

      results.push({
        prevSegmentId: prev.segmentId,
        nextSegmentId: curr.segmentId,
        transferMinutes,
        requiredMinutes,
        isSufficient: transferMinutes >= requiredMinutes && sameLocation,
        sameLocation,
        reason,
        suggestion,
      });
    }

    return results;
  }

  private getRequiredTransferMinutes(
    fromType: TransportType,
    toType: TransportType,
    fromLocation: Location,
    toLocation: Location,
    overrideMinutes?: number
  ): number {
    if (overrideMinutes) return overrideMinutes;

    let base = Math.max(
      this.DEFAULT_MIN_TRANSFER_MINUTES[fromType],
      this.DEFAULT_MIN_TRANSFER_MINUTES[toType]
    );

    if (fromType !== toType) {
      base += this.CROSS_TYPE_TRANSFER_EXTRA;
    }

    if (fromLocation.code !== toLocation.code) {
      base *= 2;
    }

    return base;
  }

  private getTransferType(
    from: Location,
    to: Location
  ): 'WALK' | 'SHUTTLE' | 'SELF' {
    if (from.code === to.code) return 'WALK';
    if (from.type === to.type) return 'SHUTTLE';
    return 'SELF';
  }

  async searchAlternativeRoutes(
    originalRouteId: string,
    earliestDepartureTime: string,
    latestDepartureTime?: string
  ): Promise<SegmentRoute[]> {
    const adapter = adapterRegistry.getAdapterByRoute(originalRouteId);
    if (!adapter) return [];

    const originalRoute = await adapter.queryRouteById(originalRouteId);
    if (!originalRoute) return [];

    const params: QueryRoutesParams = {
      transportType: originalRoute.transportType,
      departureCode: originalRoute.departure.code,
      arrivalCode: originalRoute.arrival.code,
      date: originalRoute.departureTime.slice(0, 10),
    };

    const allRoutes = await adapter.queryRoutes(params);
    return allRoutes.filter((r) => {
      const depTime = new Date(r.departureTime).getTime();
      const earliest = new Date(earliestDepartureTime).getTime();
      const match = depTime >= earliest;
      if (latestDepartureTime) {
        return match && depTime <= new Date(latestDepartureTime).getTime();
      }
      return match;
    });
  }
}

export const itineraryPlanner = new ItineraryPlanner();
