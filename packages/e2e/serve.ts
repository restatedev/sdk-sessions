// The sessions of the crash test in one endpoint: every group, or the groups
// named on the command line (ledger, shop, bank), such as
// `node serve.ts ledger shop`, the process aborting at random state requests
// (`withFaults`, of @restatedev/sessions/test/faults).
import { sdk as restate } from '@restatedev/sessions/internal';
import { withFaults } from '@restatedev/sessions/test/faults';

type Services = restate.ServeOptions['services'];

const groups: Record<string, () => Promise<Services>> = {
  ledger: async () => [(await import('@restatedev/sessions/test/ledger')).ledger],
  shop: async () => {
    const { warehouse, orders } = await import('@restatedev/sessions/test/shop');
    return [warehouse, orders];
  },
  bank: async () => {
    const { account, clock } = await import('@restatedev/sessions/test/bank');
    return [account, clock];
  },
};
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(groups);
const services = (
  await Promise.all(
    names.map((name) => {
      const group = groups[name];
      if (!group) throw new Error(`no group ${name}: ${Object.keys(groups).join(', ')}`);
      return group();
    }),
  )
).flat();
await restate.serve({ services: withFaults(services), port: Number(process.env.PORT ?? 9080) });
