import { ITransportAdapter } from './BaseTransportAdapter';
import { TrainAdapter } from './TrainAdapter';
import { BusAdapter } from './BusAdapter';
import { FerryAdapter } from './FerryAdapter';
import { ScenicAdapter } from './ScenicAdapter';
import { TransportType } from '../types';
import { logger } from '../utils';

export class AdapterRegistry {
  private adapters: Map<string, ITransportAdapter> = new Map();
  private adaptersByType: Map<TransportType, ITransportAdapter[]> = new Map();

  private static instance: AdapterRegistry;

  private constructor() {
    this.registerAdapter(new TrainAdapter());
    this.registerAdapter(new BusAdapter());
    this.registerAdapter(new FerryAdapter());
    this.registerAdapter(new ScenicAdapter());
    logger.info(`适配器注册表初始化完成，共注册 ${this.adapters.size} 个承运方适配器`);
  }

  static getInstance(): AdapterRegistry {
    if (!AdapterRegistry.instance) {
      AdapterRegistry.instance = new AdapterRegistry();
    }
    return AdapterRegistry.instance;
  }

  registerAdapter(adapter: ITransportAdapter): void {
    const key = adapter.operatorCode;
    if (this.adapters.has(key)) {
      logger.warn(`承运方适配器已存在，将被覆盖: ${key}`);
    }
    this.adapters.set(key, adapter);

    if (!this.adaptersByType.has(adapter.adapterType)) {
      this.adaptersByType.set(adapter.adapterType, []);
    }
    this.adaptersByType.get(adapter.adapterType)!.push(adapter);
    logger.info(
      `注册承运方适配器: ${adapter.operatorCode} (${adapter.operatorName}) - 类型: ${adapter.adapterType}`
    );
  }

  getAdapterByOperatorCode(operatorCode: string): ITransportAdapter | null {
    return this.adapters.get(operatorCode) || null;
  }

  getAdaptersByType(transportType: TransportType): ITransportAdapter[] {
    return this.adaptersByType.get(transportType) || [];
  }

  getAllAdapters(): ITransportAdapter[] {
    return Array.from(this.adapters.values());
  }

  getAdapterByRoute(routeId: string): ITransportAdapter | null {
    for (const adapter of this.adapters.values()) {
      const route = adapter.queryRouteByIdSync(routeId);
      if (route) {
        return adapter;
      }
    }
    return null;
  }

  async healthCheckAll(): Promise<Record<string, boolean>> {
    const results: Record<string, boolean> = {};
    for (const [code, adapter] of this.adapters.entries()) {
      results[code] = await adapter.healthCheck();
    }
    return results;
  }

  listOperators(): Array<{
    operatorCode: string;
    operatorName: string;
    transportType: TransportType;
    commissionRate: number;
  }> {
    return this.getAllAdapters().map((a) => ({
      operatorCode: a.operatorCode,
      operatorName: a.operatorName,
      transportType: a.adapterType,
      commissionRate: a.commissionRate,
    }));
  }

  destroy(): void {
    for (const adapter of this.adapters.values()) {
      const baseAdapter = adapter as any;
      if (typeof baseAdapter.destroy === 'function') {
        baseAdapter.destroy();
      }
    }
    this.adapters.clear();
    this.adaptersByType.clear();
    logger.info('适配器注册表已销毁');
  }
}

export const adapterRegistry = AdapterRegistry.getInstance();
