// 兼容入口：转导自 src/plugin-api/pricing.js，与控制台读模型共用同一套官方 API 定价与峰谷折算。
export {
  stripModelChannel,
  lookupOfficialApiPricing,
  priceModelBucket,
  priceModelsMap,
  priceDaysFromDayModels,
  formatOfficialApiCost
} from '../../../src/plugin-api/pricing.js';
