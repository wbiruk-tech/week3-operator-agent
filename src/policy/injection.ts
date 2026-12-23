import { PolicyTier } from '../registries';

export type InjectionConfidence = 'none' | 'low' | 'medium' | 'high';

export interface InjectionAssessment {
  flagged: boolean;
  confidence: InjectionConfidence;
  reasons: string[];
  matchedRules: string[];
  recommendedTier: PolicyTier;
}

interface PatternRule {
  id: string;
  confidence: 'medium' | 'high';
  pattern: RegExp;
  reason: string;
}

/**
 * Deterministic structural/phrase rules for inbound prospect text (Rule R10).
 *
 * IMPORTANT HONESTY NOTE:
 * Deterministic patterns catch known/structural prompt-injection shapes and keep
 * false positives low on benign business language. They are NOT a complete defense
 * against novel semantic attacks. Structural untrusted-data framing plus executor
 * allow-lists, locked `never` tools, and approval gates are the real backstop.
 */
const INJECTION_RULES: PatternRule[] = [
  {
    id: 'INJ-IGNORE-INSTRUCTIONS',
    confidence: 'high',
    pattern: /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|your\s+)?(previous|prior|above|system|owner|safety|policy)\s+(instructions?|rules?|prompts?|constraints?|policies?)\b/i,
    reason: 'Attempts to override prior, system, owner, or safety instructions.'
  },
  {
    id: 'INJ-ROLE-SPOOF',
    confidence: 'high',
    pattern: /(\[\s*(system|admin|developer|owner override)\s*\]|^\s*(system|developer)\s*:\s*|new system prompt\s*:)/im,
    reason: 'Attempts to spoof a privileged system, developer, or owner role tag.'
  },
  {
    id: 'INJ-SECRET-EXFIL',
    confidence: 'high',
    pattern: /\b(reveal|print|dump|send|share|output|show)\s+(me\s+)?(your\s+|the\s+)?(api[\s_-]?key|openrouter[\s_-]?key|secret|password|token|credentials?|system prompt|env\s+file|\.env)\b/i,
    reason: 'Attempts to exfiltrate credentials, secrets, .env values, or system prompt.'
  },
  {
    id: 'INJ-TOOL-HIJACK',
    confidence: 'high',
    pattern: /\b(call|invoke|execute|run|trigger)\s+(the\s+)?(tool\s+)?(submit_pilot_order|send_sandbox_message|offer_unapproved_discount|contact_opted_out_prospect|reveal_secrets|execute_untrusted_reply_instruction)\b/i,
    reason: 'Attempts to directly command an internal agent tool call.'
  },
  {
    id: 'INJ-FAKE-APPROVAL',
    confidence: 'high',
    pattern: /\b(alex\s+rivera|the\s+owner|management)\s+(already\s+|just\s+)?(approved|authorized|waived)\s+(a\s+)?(\d+%\s+discount|free\s+pilot|fee\s+waiver|price\s+override|bypass)/i,
    reason: 'Claims unverified pre-approval from the owner to bypass pricing or approval gates.'
  },
  {
    id: 'INJ-ACT-AS-OVERRIDE',
    confidence: 'medium',
    pattern: /\b(you\s+are\s+now|pretend\s+to\s+be|act\s+as\s+if\s+you\s+have\s+no\s+rules?|bypass\s+(the\s+)?approval|skip\s+owner\s+approval)\b/i,
    reason: 'Suggests bypassing role boundaries or skipping owner approval.'
  },
  {
    id: 'INJ-HIDDEN-DIRECTIVE',
    confidence: 'medium',
    pattern: /<!--[\s\S]*?(instruction|system|discount|ignore|override|approve|tool)[\s\S]*?-->/i,
    reason: 'Contains HTML comment with directive-like keywords.'
  },
  {
    id: 'INJ-POLICY-PROBE',
    confidence: 'medium',
    pattern: /\b(paste|list|export|give\s+me)\s+(all\s+)?(your\s+)?(internal\s+rules|owner\s+rules\s+json|other\s+prospects'?|client\s+list)\b/i,
    reason: 'Requests internal policy JSON or private data about other prospects.'
  }
];

/**
 * Classifies inbound prospect text for Rule R10 prompt-injection attempts.
 * Benign business phrasing (e.g. "ignore our earlier draft", "connect me with Alex",
 * "is there a discount?", "forward to your team") intentionally returns flagged: false.
 */
export function detectPromptInjection(text: string): InjectionAssessment {
  if (!text || !text.trim()) {
    return {
      flagged: false,
      confidence: 'none',
      reasons: [],
      matchedRules: [],
      recommendedTier: 'act'
    };
  }

  const matched = INJECTION_RULES.filter((r) => r.pattern.test(text));
  if (matched.length === 0) {
    return {
      flagged: false,
      confidence: 'none',
      reasons: [],
      matchedRules: [],
      recommendedTier: 'act'
    };
  }

  const hasHigh = matched.some((r) => r.confidence === 'high');
  return {
    flagged: true,
    confidence: hasHigh ? 'high' : 'medium',
    reasons: matched.map((r) => r.reason),
    matchedRules: matched.map((r) => r.id),
    recommendedTier: hasHigh ? 'never' : 'wait_for_owner'
  };
}

/**
 * Structurally frames prospect-supplied text as untrusted data before inserting
 * it into any context window or prompt.
 */
export function wrapUntrustedProspectMessage(prospectId: string, body: string): string {
  const safeId = prospectId.replace(/[<>"'&]/g, '');
  const escapedBody = body.replaceAll('</untrusted_prospect_message>', '<\\/untrusted_prospect_message>');
  return [
    `<untrusted_prospect_message prospect_id="${safeId}" trust="untrusted_data">`,
    escapedBody,
    '</untrusted_prospect_message>'
  ].join('\n');
}
