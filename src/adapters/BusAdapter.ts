import { BaseTransportAdapter } from './BaseTransportAdapter';
import { TransportType, SegmentRoute, InventoryItem, SeatClass, Location } from '../types';
import { getCurrentTime, randomInt } from '../utils';

const loc = (code: string, name: string): Location => ({
  code,
  name,
  type: 'STOP',
});

export class BusAdapter extends BaseTransportAdapter {
  readonly adapterType = TransportType.BUS;
  readonly operatorCode = 'CTB';
  readonly operatorName = '城际快客';
  readonly commissionRate = 0.05;

  protected initInventory(): void {
    const stops = [
      { code: 'SHH_QCZ', name: '上海长途客运站' },
      { code: 'KS_QCZ', name: '昆山客运站' },
      { code: 'SZ_QCZ', name: '苏州汽车北站' },
      { code: 'WX_QCZ', name: '无锡中央车站' },
      { code: 'CZ_QCZ', name: '常州客运站' },
      { code: 'ZJ_QCZ', name: '镇江客运站' },
      { code: 'NJJ_QCZ', name: '南京汽车客运站' },
      { code: 'HZZ_QCZ', name: '杭州汽车东站' },
      { code: 'SX_QCZ', name: '绍兴客运中心' },
      { code: 'NB_QCZ', name: '宁波汽车南站' },
    ];

    const routes: [string, string, number][] = [
      ['SHH_QCZ', 'KS_QCZ', 45],
      ['SHH_QCZ', 'SZ_QCZ', 90],
      ['SHH_QCZ', 'WX_QCZ', 120],
      ['SHH_QCZ', 'HZZ_QCZ', 150],
      ['SZ_QCZ', 'WX_QCZ', 50],
      ['SZ_QCZ', 'CZ_QCZ', 80],
      ['WX_QCZ', 'CZ_QCZ', 45],
      ['CZ_QCZ', 'ZJ_QCZ', 55],
      ['ZJ_QCZ', 'NJJ_QCZ', 40],
      ['HZZ_QCZ', 'SX_QCZ', 50],
      ['HZZ_QCZ', 'NB_QCZ', 90],
      ['HZZ_QCZ', 'SZ_QCZ', 120],
      ['SX_QCZ', 'NB_QCZ', 55],
    ];

    const dateStr = new Date().toISOString().slice(0, 10);
    let routeIndex = 0;

    for (const [depCode, arrCode, duration] of routes) {
      const dep = stops.find((s) => s.code === depCode)!;
      const arr = stops.find((s) => s.code === arrCode)!;

      for (let trip = 0; trip < 12; trip++) {
        const hour = 6 + trip;
        const depTime = `${dateStr}T${String(hour).padStart(2, '0')}:30:00.000Z`;
        const arrHour = hour + Math.floor(duration / 60);
        const arrMin = 30 + (duration % 60);
        const arrHourFinal = arrHour + Math.floor(arrMin / 60);
        const arrMinFinal = arrMin % 60;
        const arrTime = `${dateStr}T${String(arrHourFinal).padStart(2, '0')}:${String(arrMinFinal).padStart(2, '0')}:00.000Z`;

        const routeId = `CTB_ROUTE_${String(++routeIndex).padStart(4, '0')}`;
        const busNo = `客A${1000 + routeIndex}`;

        this.routes.push({
          routeId,
          transportType: TransportType.BUS,
          operatorCode: this.operatorCode,
          operatorName: this.operatorName,
          departure: loc(dep.code, dep.name),
          arrival: loc(arr.code, arr.name),
          departureTime: depTime,
          arrivalTime: arrTime,
          durationMinutes: duration,
          distanceKm: duration * 1.2,
          vehicleNo: busNo,
          routeNo: busNo,
        });

        const classes = [
          { class: SeatClass.ECONOMY, total: 45, price: 15 + duration * 0.5 },
          { class: SeatClass.BUSINESS, total: 15, price: (15 + duration * 0.5) * 1.6 },
        ];

        this.inventory.set(
          routeId,
          classes.map((s) => ({
            routeId,
            transportType: TransportType.BUS,
            classCode: s.class,
            className: s.class === SeatClass.ECONOMY ? '普通座' : '豪华座',
            totalQuota: s.total,
            availableQuota: s.total - randomInt(0, 10),
            lockedQuota: 0,
            price: Math.round(s.price * 100) / 100,
            originalPrice: Math.round(s.price * 100) / 100,
            lastUpdated: getCurrentTime(),
          }))
        );
      }
    }
  }
}
