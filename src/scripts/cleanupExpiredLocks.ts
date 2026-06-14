import { InventoryLockService } from '../modules/InventoryLockService';
import { getCurrentTime, logger } from '../utils';

async function runCleanup() {
  console.log('\n');
  console.log('='.repeat(70));
  console.log('  多式联运票务系统 - 过期库存锁清理脚本');
  console.log('='.repeat(70));
  console.log('  启动时间:', getCurrentTime());
  console.log('='.repeat(70));

  const inventoryLockService = new InventoryLockService();

  console.log('\n[1/3] 停止内置自动清理定时器，改用手动清理...');
  // @ts-ignore - 访问私有成员进行手动清理
  clearInterval(inventoryLockService.cleanupTimer);

  console.log('\n[2/3] 查看清理前锁统计...');
  const beforeStats = inventoryLockService.getLockStats();
  console.log('    锁总数:', beforeStats.total);
  console.log('    活跃锁数量:', beforeStats.active);
  console.log('    已过期数量:', beforeStats.expired);
  console.log('    已释放数量:', beforeStats.released);
  console.log('    已确认数量:', beforeStats.confirmed);

  console.log('\n[3/3] 执行强制过期锁清理...');
  const clearedCount = await inventoryLockService.forceCleanupAllExpired();

  const afterStats = inventoryLockService.getLockStats();
  console.log('    本轮清理锁数量:', clearedCount);
  console.log('    清理后活跃锁:', afterStats.active);
  console.log('    清理后已过期:', afterStats.expired);
  console.log('    历史释放总数:', afterStats.released);

  console.log('\n');
  console.log('='.repeat(70));
  console.log('  ✅ 过期锁清理完成');
  console.log('='.repeat(70));
  console.log('  完成时间:', getCurrentTime());
  console.log('  本次清理数量:', clearedCount);
  console.log('='.repeat(70));
  console.log('\n');

  process.exit(0);
}

runCleanup().catch((e) => {
  logger.error('过期锁清理脚本执行失败', { error: e.message, stack: e.stack });
  console.error('\n❌ 清理失败:', e.message);
  process.exit(1);
});
