import { BaseTransportAdapter } from './BaseTransportAdapter';
import { TransportType, SegmentRoute, InventoryItem, Location } from '../types';
import { getCurrentTime, randomInt } from '../utils';

const loc = (code: string, name: string): Location => ({
  code,
  name,
  type: 'SCENIC_ENTRANCE',
});

export class ScenicAdapter extends BaseTransportAdapter {
  readonly adapterType = TransportType.SCENIC;
  readonly operatorCode = 'CTC';
  readonly operatorName = '中国文旅景区联盟';
  readonly commissionRate = 0.08;

  protected initInventory(): void {
    const scenicSpots = [
      { code: 'SZHH', name: '苏州拙政园-南门入口', city: '苏州' },
      { code: 'SZSG', name: '苏州拙政园-北门出口', city: '苏州' },
      { code: 'HZWH', name: '杭州西湖-断桥入口', city: '杭州' },
      { code: 'HZWS', name: '杭州西湖-雷峰塔出口', city: '杭州' },
      { code: 'EMC', name: '峨眉山-黄湾入口', city: '乐山' },
      { code: 'EMS', name: '峨眉山-金顶出口', city: '乐山' },
      { code: 'LHM', name: '丽江古城-大水车入口', city: '丽江' },
      { code: 'LHE', name: '丽江古城-南门出口', city: '丽江' },
      { code: 'BLZ', name: '布达拉宫-正门入口', city: '拉萨' },
      { code: 'BLE', name: '布达拉宫-后山出口', city: '拉萨' },
      { code: 'SMH', name: '三亚蜈支洲岛-码头入口', city: '三亚' },
      { code: 'SME', name: '三亚蜈支洲岛-码头出口', city: '三亚' },
    ];

    const routes: [string, string, number][] = [
      ['SZHH', 'SZSG', 120],
      ['HZWH', 'HZWS', 120],
      ['EMC', 'EMS', 180],
      ['LHM', 'LHE', 150],
      ['BLZ', 'BLE', 150],
      ['SMH', 'SME', 240],
    ];

    const dateStr = new Date().toISOString().slice(0, 10);
    let routeIndex = 0;

    for (const [depCode, arrCode, duration] of routes) {
      const dep = scenicSpots.find((s) => s.code === depCode)!;
      const arr = scenicSpots.find((s) => s.code === arrCode)!;

      for (let session = 0; session < 4; session++) {
        const hour = 8 + session * 3;
        const depTime = `${dateStr}T${String(hour).padStart(2, '0')}:00:00.000Z`;
        const arrHour = hour + Math.floor(duration / 60);
        const arrMin = duration % 60;
        const arrTime = `${dateStr}T${String(arrHour).padStart(2, '0')}:${String(arrMin).padStart(2, '0')}:00.000Z`;

        const routeId = `CTC_ROUTE_${String(++routeIndex).padStart(4, '0')}`;
        const spotCode = depCode.slice(0, 2);
        const sessionName = session === 0 ? '上午场' : session === 1 ? '午场' : session === 2 ? '下午场' : '晚场';

        this.routes.push({
          routeId,
          transportType: TransportType.SCENIC,
          operatorCode: this.operatorCode,
          operatorName: this.operatorName,
          departure: loc(dep.code, dep.name),
          arrival: loc(arr.code, arr.name),
          departureTime: depTime,
          arrivalTime: arrTime,
          durationMinutes: duration,
          distanceKm: duration * 0.01,
          vehicleNo: `${spotCode}-${sessionName}`,
          routeNo: `${spotCode}-${sessionName}`,
        });

        const classes = [
          {
            class: 'STANDARD',
            name: '标准票',
            total: 2000,
            price: this.getBasePrice(depCode),
          },
          {
            class: 'VIP',
            name: 'VIP通道票',
            total: 200,
            price: this.getBasePrice(depCode) * 2,
          },
          {
            class: 'GUIDED',
            name: '含导游票',
            total: 100,
            price: this.getBasePrice(depCode) * 1.5,
          },
        ];

        this.inventory.set(
          routeId,
          classes.map((s) => ({
            routeId,
            transportType: TransportType.SCENIC,
            classCode: s.class,
            className: s.name,
            totalQuota: s.total,
            availableQuota: s.total - randomInt(0, Math.floor(s.total * 0.4)),
            lockedQuota: 0,
            price: Math.round(s.price * 100) / 100,
            originalPrice: Math.round(s.price * 100) / 100,
            lastUpdated: getCurrentTime(),
          }))
        );
      }
    }
  }

  private getBasePrice(code: string): number {
    const priceMap: Record<string, number> = {
      SZHH: 90,
      HZWH: 0,
      EMC: 160,
      LHM: 50,
      BLZ: 200,
      SMH: 168,
    };
    return priceMap[code] || 100;
  }
}
