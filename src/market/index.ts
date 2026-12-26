import fs from 'node:fs';
import path from 'node:path';
import {
  MarketDefinition,
  MarketDefinitionSchema,
  OwnerScript,
  OwnerScriptSchema
} from './schema';

export * from './replay';
export * from './schema';

export interface MarketInputs {
  market: MarketDefinition;
  ownerScript: OwnerScript;
}

function defaultMarketDirectory(): string {
  const candidates = [
    path.resolve(__dirname, '../../market'),
    path.resolve(__dirname, '../../../market')
  ];
  const directory = candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, 'prospects.json'))
  );
  if (!directory) throw new Error('Could not locate the local market data directory.');
  return directory;
}

export function loadMarketInputs(directory = defaultMarketDirectory()): MarketInputs {
  const marketPath = path.join(directory, 'prospects.json');
  const ownerScriptPath = path.join(directory, 'owner-script.json');
  const market = MarketDefinitionSchema.parse(
    JSON.parse(fs.readFileSync(marketPath, 'utf8')) as unknown
  );
  const ownerScript = OwnerScriptSchema.parse(
    JSON.parse(fs.readFileSync(ownerScriptPath, 'utf8')) as unknown
  );
  if (market.startDate !== ownerScript.startDate || market.weeks !== ownerScript.weeks) {
    throw new Error('Market and owner script must share the same four-week simulation window.');
  }
  const prospectIds = new Set(market.prospects.map((prospect) => prospect.id));
  const unknownDeniedProspects = ownerScript.outreachApproval.deniedProspectIds.filter(
    (prospectId) => !prospectIds.has(prospectId)
  );
  if (unknownDeniedProspects.length > 0) {
    throw new Error('Owner script references denied prospects that are not present in the local market.');
  }
  return { market, ownerScript };
}
