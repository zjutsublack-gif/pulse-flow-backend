import { GoogleGenAI, Type } from '@google/genai';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// 'gemini-4-hydrogen' (the previous value) is not a real model and every AI call
// failed with 404. Use a current fast model; override with GEMINI_MODEL if needed.
const AI_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';
const AI_TIMEOUT_MS = 20_000;

async function generateJson(prompt: string, systemInstruction: string, schema: any) {
  const ai = getAiClient();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const response = await ai.models.generateContent({
      model: AI_MODEL,
      contents: prompt,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: schema,
        abortSignal: controller.signal,
      } as any,
    });
    return JSON.parse((response.text ?? '{}').trim());
  } finally {
    clearTimeout(timer);
  }
}

export interface LeadContextInput {
  businessName: string;
  category?: string;
  businessStatus?: string;
  yearsInBusiness?: string;
  rating?: number;
  reviewCount?: number;
  reviewHighlight?: string;
  serviceHighlights?: string;
  websiteClean?: string;
  city?: string;
  state?: string;
  tags?: string[];
  phoneE164?: string;
  emailPrimary?: string;
}

export interface PersonalizedOutreachResult {
  recommendedChannel: 'WHATSAPP' | 'GMAIL';
  subject: string;
  body: string;
  followUp: string;
  reasoning: string;
}

export async function personalizeLeadOutreach(params: {
  lead: LeadContextInput;
  missionPrompt: string;
  preferredChannel?: 'AUTO' | 'WHATSAPP' | 'GMAIL';
}): Promise<PersonalizedOutreachResult> {
  const { lead, missionPrompt, preferredChannel = 'AUTO' } = params;

  const hasWebsite = Boolean(lead.websiteClean && lead.websiteClean.trim().length > 0);
  const prompt = [
    `Mission / Offer: ${missionPrompt}`,
    `Preferred Channel Constraint: ${preferredChannel}`,
    `Lead Profile:`,
    `- Business Name: ${lead.businessName}`,
    `- Category: ${lead.category || 'Local Business'}`,
    `- Status: ${lead.businessStatus || 'Unknown'}`,
    `- Years in Business: ${lead.yearsInBusiness || 'N/A'}`,
    `- Google Rating: ${lead.rating ?? 'N/A'} (${lead.reviewCount ?? 0} reviews)`,
    `- Customer Highlight: ${lead.reviewHighlight || 'N/A'}`,
    `- Service Highlights: ${lead.serviceHighlights || 'N/A'}`,
    `- Website: ${hasWebsite ? lead.websiteClean : 'NONE (No Website)'}`,
    `- Location: ${[lead.city, lead.state].filter(Boolean).join(', ') || 'Local'}`,
    `- Tags: ${(lead.tags || []).join(', ') || 'None'}`,
    `- Available Contact: Phone=${lead.phoneE164 || 'None'}, Email=${lead.emailPrimary || 'None'}`,
    '',
    'Write a hyper-personalized, human-sounding B2B outreach message and a 3-day follow-up.',
    'Keep WhatsApp messages concise (2-4 sentences). For Gmail, include a compelling subject line.',
    'Do not use generic fluff or placeholders like [Your Name] if avoidable; write clean ready-to-send copy.',
  ].join('\n');

  const parsed = await generateJson(prompt,
        'You are an expert B2B outbound sales copywriter specializing in local service businesses from Google Maps.',
        {
        type: Type.OBJECT,
        properties: {
          recommendedChannel: {
            type: Type.STRING,
            description: 'Either WHATSAPP or GMAIL based on available contact fields and profile.',
          },
          subject: {
            type: Type.STRING,
            description: 'Short, curiosity-driven email subject line (under 65 chars).',
          },
          body: {
            type: Type.STRING,
            description: 'Personalized first-touch outreach message.',
          },
          followUp: {
            type: Type.STRING,
            description: 'Short, polite 3-day follow-up message.',
          },
          reasoning: {
            type: Type.STRING,
            description: 'One-sentence explanation of why this angle and channel were chosen.',
          },
        },
        required: ['recommendedChannel', 'subject', 'body', 'followUp', 'reasoning'],
        }) as Partial<PersonalizedOutreachResult>;
  const channel: 'WHATSAPP' | 'GMAIL' =
    preferredChannel === 'WHATSAPP'
      ? 'WHATSAPP'
      : preferredChannel === 'GMAIL'
        ? 'GMAIL'
        : parsed.recommendedChannel === 'GMAIL' && lead.emailPrimary
          ? 'GMAIL'
          : lead.phoneE164
            ? 'WHATSAPP'
            : 'GMAIL';

  return {
    recommendedChannel: channel,
    subject: parsed.subject || `Quick question for ${lead.businessName}`,
    body: parsed.body || '',
    followUp: parsed.followUp || '',
    reasoning: parsed.reasoning || 'Tailored to business rating, location, and web presence.',
  };
}

export async function suggestInboxReplies(params: {
  leadName: string;
  leadCategory?: string;
  leadCity?: string;
  channel: 'WHATSAPP' | 'GMAIL';
  messages: Array<{ direction: 'INBOUND' | 'OUTBOUND'; body: string }>;
}): Promise<Array<{ label: string; text: string }>> {
  const transcript = params.messages
    .slice(-8)
    .map((m) => `${m.direction === 'INBOUND' ? 'Lead' : 'You'}: ${m.body}`)
    .join('\n');

  const parsed = await generateJson([
      `Business: ${params.leadName} (${params.leadCategory || 'Local Business'} in ${params.leadCity || 'Local'})`,
      `Channel: ${params.channel}`,
      `Recent Messages:\n${transcript}`,
      'Generate 3 distinct, natural one-tap replies: (1) Book Quick Call, (2) Share Value / Example, (3) Soft Clarification.',
    ].join('\n\n'),
      'You write crisp, natural sales replies matched to the channel tone.',
      {
        type: Type.OBJECT,
        properties: {
          replies: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                label: { type: Type.STRING },
                text: { type: Type.STRING },
              },
              required: ['label', 'text'],
            },
          },
        },
        required: ['replies'],
      }) as {
    replies?: Array<{ label: string; text: string }>;
  };
  return (parsed.replies || []).slice(0, 3);
}

export async function classifyInboundReply(params: {
  messageBody: string;
  businessName: string;
}): Promise<{
  intent: 'INTERESTED' | 'QUESTION' | 'OBJECTION' | 'NOT_INTERESTED';
  recommendedState: 'INTERESTED' | 'REPLIED' | 'FOLLOW_UP';
  summary: string;
}> {
  const parsed = await generateJson(
    `Business: ${params.businessName}\nInbound Message: "${params.messageBody}"`,
        'Classify the inbound sales reply intent and recommend the CRM state (INTERESTED, REPLIED, or FOLLOW_UP).',
        {
        type: Type.OBJECT,
        properties: {
          intent: {
            type: Type.STRING,
            description: 'INTERESTED | QUESTION | OBJECTION | NOT_INTERESTED',
          },
          recommendedState: {
            type: Type.STRING,
            description: 'INTERESTED | REPLIED | FOLLOW_UP',
          },
          summary: {
            type: Type.STRING,
          },
        },
        required: ['intent', 'recommendedState', 'summary'],
        }) as {
    intent?: string;
    recommendedState?: string;
    summary?: string;
  };

  const intent =
    parsed.intent === 'INTERESTED' ||
    parsed.intent === 'QUESTION' ||
    parsed.intent === 'OBJECTION' ||
    parsed.intent === 'NOT_INTERESTED'
      ? parsed.intent
      : 'QUESTION';

  const recommendedState =
    parsed.recommendedState === 'INTERESTED' ||
    parsed.recommendedState === 'REPLIED' ||
    parsed.recommendedState === 'FOLLOW_UP'
      ? parsed.recommendedState
      : intent === 'INTERESTED'
        ? 'INTERESTED'
        : 'REPLIED';

  return {
    intent,
    recommendedState,
    summary: parsed.summary || 'Inbound reply classified.',
  };
}

export async function buildWorkflowDraftFromPrompt(params: { prompt: string }) {
  const instructions = params.prompt.trim().slice(0, 4000);
  if (!instructions) throw new Error('Describe the workflow you want to build');
  const parsed = await generateJson(
    `Create a concise workflow title and a practical, safe outreach mission from these instructions.\n\n${instructions}`,
    'You design B2B lead outreach workflows. Preserve the user\'s intent, do not invent product claims, and return concise text only in the required JSON fields.',
    {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: 'A clear workflow name, at most 80 characters.' },
        aiMissionPrompt: { type: Type.STRING, description: 'An actionable outreach mission prompt for per-lead AI personalization.' },
      },
      required: ['name', 'aiMissionPrompt'],
    },
  ) as { name?: string; aiMissionPrompt?: string };
  const name = String(parsed.name || '').trim().slice(0, 80);
  const aiMissionPrompt = String(parsed.aiMissionPrompt || '').trim().slice(0, 2000);
  if (!name || !aiMissionPrompt) throw new Error('AI did not return a complete workflow draft');
  return { name, aiMissionPrompt };
}
