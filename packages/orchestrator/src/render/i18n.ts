import type { Language } from "@apptoria/core";

export type ClientLabels = {
  plan: string;
  goal: string;
  scope: string;
  outOfScope: string;
  decisions: string;
  assumptions: string;
  assumptionsHint: string;
  checks: string;
  steps: string;
  technology: string;
  none: string;
  questionnaire: string;
  whyItMatters: string;
  options: string;
  suggested: string;
  details: string;
  ifUnanswered: string;
};

/** Labels for client artifacts, in the requester's language. */
export const CLIENT_LABELS: Record<Language, ClientLabels> = {
  en: {
    plan: "Plan",
    goal: "Goal",
    scope: "What will be built",
    outOfScope: "Not included",
    decisions: "Decisions",
    assumptions: "Assumptions we made",
    assumptionsHint: "Tell us if any of these is wrong and we will adjust the plan.",
    checks: "How it will be checked",
    steps: "Delivery steps",
    technology: "Technology",
    none: "None.",
    questionnaire: "Questions",
    whyItMatters: "Why it matters",
    options: "Options",
    suggested: "suggested",
    details: "Details",
    ifUnanswered: "If unanswered",
  },
  es: {
    plan: "Plan",
    goal: "Objetivo",
    scope: "Qué se va a construir",
    outOfScope: "No incluido",
    decisions: "Decisiones",
    assumptions: "Supuestos que asumimos",
    assumptionsHint: "Avísanos si alguno no es correcto y ajustaremos el plan.",
    checks: "Cómo se va a comprobar",
    steps: "Etapas de entrega",
    technology: "Tecnología",
    none: "Ninguno.",
    questionnaire: "Preguntas",
    whyItMatters: "Por qué importa",
    options: "Opciones",
    suggested: "sugerida",
    details: "Detalles",
    ifUnanswered: "Si no se responde",
  },
};

export function clientLabels(language: Language): ClientLabels {
  return CLIENT_LABELS[language];
}
