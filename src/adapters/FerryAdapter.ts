import { BaseTransportAdapter } from './BaseTransportAdapter';
import { TransportType, SegmentRoute, InventoryItem, CabinClass, Location } from '../types';
import { getCurrentTime, randomInt } from '../utils';

const loc = (code: string, name: string): Location => ({
  code,
  name,
  type: 'PORT',
});

export class FerryAdapter extends BaseTransportAdapter {
  readonly adapterType = TransportType.FERRY;
  readonly operatorCode = 'CFC';
  readonly operatorName = '中海客运轮渡';
  readonly commissionRate = 0.03;

  protected initInventory(): void {
    const ports = [
      { code: 'SHA_PORT', name: '上海吴淞口国际邮轮港' },
      { code: 'NGB_PORT', name: '宁波舟山港' },
      { code: 'WZ_PORT', name: '温州港' },
      { code: 'XM_PORT', name: '厦门国际邮轮中心' },
      { code: 'SZ_PORT', name: '深圳蛇口邮轮母港' },
      { code: 'HK_PORT', name: '香港中港码头' },
      { code: 'ZH_PORT', name: '珠海九洲港' },
      { code: 'HAIKOU_PORT', name: '海口秀英港' },
    ];

    const routes: [string, string, number, string[]][] = [
      ['SHA_PORT', 'NGB_PORT', 120, ['东海1号', '东海2号', '东海3号', '东海4号', '东海5号']],
      ['SHA_PORT', 'WZ_PORT', 240, ['远洋之星', '远洋明珠']],
      ['NGB_PORT', 'XM_PORT', 300, ['海峡号', '海峡2号']],
      ['XM_PORT', 'SZ_PORT', 240, ['鹭江号', '鹭江2号']],
      ['SZ_PORT', 'HK_PORT', 120, ['深港快轮1号', '深港快轮2号', '深港快轮3号']],
      ['SZ_PORT', 'ZH_PORT', 90, ['珠港澳1号', '珠港澳2号']],
      ['HK_PORT', 'ZH_PORT', 120, ['港澳之星', '港澳明珠']],
      ['HAIKOU_PORT', 'SZ_PORT', 600, ['南海明珠', '南海之星']],
    ];

    const dateStr = new Date().toISOString().slice(0, 10);
    let routeIndex = 0;

    for (const [depCode, arrCode, duration, ferryNos] of routes) {
      const dep = ports.find((s) => s.code === depCode)!;
      const arr = ports.find((s) => s.code === arrCode)!;
      let hour = 6;

      for (const ferryNo of ferryNos) {
        const depTime = `${dateStr}T${String(hour).padStart(2, '0')}:00:00.000Z`;
        const arrHour = hour + Math.floor(duration / 60);
        const arrMin = duration % 60;
        const arrTime = `${dateStr}T${String(arrHour).padStart(2, '0')}:${String(arrMin).padStart(2, '0')}:00.000Z`;

        const routeId = `CFC_ROUTE_${String(++routeIndex).padStart(4, '0')}`;
        this.routes.push({
          routeId,
          transportType: TransportType.FERRY,
          operatorCode: this.operatorCode,
          operatorName: this.operatorName,
          departure: loc(dep.code, dep.name),
          arrival: loc(arr.code, arr.name),
          departureTime: depTime,
          arrivalTime: arrTime,
          durationMinutes: duration,
          distanceKm: duration * 0.8,
          vehicleNo: ferryNo,
          routeNo: ferryNo,
        });

        const classes = [
          { class: CabinClass.ECONOMY, total: 300, price: 80 + duration * 0.4 },
          { class: CabinClass.BUSINESS, total: 80, price: (80 + duration * 0.4) * 1.8 },
          { class: CabinClass.FIRST, total: 40, price: (80 + duration * 0.4) * 2.5 },
          { class: CabinClass.DELUXE, total: 20, price: (80 + duration * 0.4) * 3.5 },
        ];

        this.inventory.set(
          routeId,
          classes.map((s) => ({
            routeId,
            transportType: TransportType.FERRY,
            classCode: s.class,
            className:
              s.class === CabinClass.ECONOMY
                ? '普通舱'
                : s.class === CabinClass.BUSINESS
                ? '商务舱'
                : s.class === CabinClass.FIRST
                ? '头等舱'
                : '豪华套房',
            totalQuota: s.total,
            availableQuota: s.total - randomInt(0, Math.floor(s.total * 0.3)),
            lockedQuota: 0,
            price: Math.round(s.price * 100) / 100,
            originalPrice: Math.round(s.price * 100) / 100,
            lastUpdated: getCurrentTime(),
          }))
        );
        hour += 3;
      }
    }
  }
}
