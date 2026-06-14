import { BaseTransportAdapter } from './BaseTransportAdapter';
import { TransportType, SegmentRoute, InventoryItem, SeatClass, Location } from '../types';
import { getCurrentTime, randomInt } from '../utils';

const loc = (code: string, name: string): Location => ({
  code,
  name,
  type: 'STATION',
});

export class TrainAdapter extends BaseTransportAdapter {
  readonly adapterType = TransportType.TRAIN;
  readonly operatorCode = 'CRH';
  readonly operatorName = '中国铁路';
  readonly commissionRate = 0.02;

  protected initInventory(): void {
    const stations = [
      { code: 'BJS', name: '北京南' },
      { code: 'SHH', name: '上海虹桥' },
      { code: 'NJJ', name: '南京南' },
      { code: 'HZZ', name: '杭州东' },
      { code: 'GZG', name: '广州南' },
      { code: 'SZQ', name: '深圳北' },
      { code: 'CDU', name: '成都东' },
      { code: 'CQJ', name: '重庆北' },
    ];

    const routes: [string, string, number, string[]][] = [
      ['BJS', 'SHH', 280, ['G1', 'G5', 'G11', 'G17', 'G21']],
      ['BJS', 'NJJ', 210, ['G101', 'G105', 'G107']],
      ['SHH', 'NJJ', 60, ['G7001', 'G7005', 'G7009']],
      ['SHH', 'HZZ', 45, ['G7301', 'G7305', 'G7309']],
      ['NJJ', 'HZZ', 90, ['G7601', 'G7605', 'G7609']],
      ['GZG', 'SZQ', 30, ['G6201', 'G6205', 'G6209']],
      ['CDU', 'CQJ', 75, ['G8501', 'G8505', 'G8509']],
    ];

    const dateStr = new Date().toISOString().slice(0, 10);
    let routeIndex = 0;

    for (const [depCode, arrCode, duration, trainNos] of routes) {
      const dep = stations.find((s) => s.code === depCode)!;
      const arr = stations.find((s) => s.code === arrCode)!;
      let hour = 7;

      for (let trip = 0; trip < 8; trip++) {
        const trainNo = trainNos[trip % trainNos.length] + (trip >= trainNos.length ? String(trip) : '');
        const depTime = `${dateStr}T${String(hour).padStart(2, '0')}:00:00.000Z`;
        const arrHour = hour + Math.floor(duration / 60);
        const arrMin = duration % 60;
        const arrTime = `${dateStr}T${String(arrHour).padStart(2, '0')}:${String(arrMin).padStart(2, '0')}:00.000Z`;

        const routeId = `CRH_ROUTE_${String(++routeIndex).padStart(4, '0')}`;
        this.routes.push({
          routeId,
          transportType: TransportType.TRAIN,
          operatorCode: this.operatorCode,
          operatorName: this.operatorName,
          departure: loc(dep.code, dep.name),
          arrival: loc(arr.code, arr.name),
          departureTime: depTime,
          arrivalTime: arrTime,
          durationMinutes: duration,
          distanceKm: duration * 3,
          vehicleNo: trainNo,
          routeNo: trainNo,
        });

        const totalSeats = [
          { class: SeatClass.ECONOMY, total: 800, price: 55 + duration * 1.5 },
          { class: SeatClass.BUSINESS, total: 100, price: (55 + duration * 1.5) * 2.5 },
          { class: SeatClass.FIRST, total: 200, price: (55 + duration * 1.5) * 1.8 },
        ];

        this.inventory.set(
          routeId,
          totalSeats.map((s) => ({
            routeId,
            transportType: TransportType.TRAIN,
            classCode: s.class,
            className: s.class === SeatClass.ECONOMY ? '二等座' : s.class === SeatClass.BUSINESS ? '商务座' : '一等座',
            totalQuota: s.total,
            availableQuota: s.total - randomInt(0, 50),
            lockedQuota: 0,
            price: Math.round(s.price * 100) / 100,
            originalPrice: Math.round(s.price * 100) / 100,
            lastUpdated: getCurrentTime(),
          }))
        );
        hour += 1;
      }
    }
  }
}
