// R4.7-final：控制台用例层装配入口。
//
// read-model / commands 的构造函数按领域分组放在 ./facets/ 下；这里只做组合，
// 不再承载 899 行的具体装配细节。动态值仍以对象引用传入，读模型每次调用现读。

import { createReadModels } from './facets/read-models.js';
import { createCommands } from './facets/commands.js';

export function createConsoleFacets(services = {}, opts = {}) {
  return {
    readModels: createReadModels(services, opts),
    commands: createCommands(services, opts)
  };
}
