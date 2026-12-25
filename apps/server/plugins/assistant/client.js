// "assistant" plugin, browser side: entries in the menu of a selection (summarise, translate, improve, continue, ask),
// and a panel under the passage where the answer is written as it comes, to accept, insert below or discard.

const TEXTS = {
  en: {
    menu: "AI",
    summarize: "Summarise",
    translate: "Translate to…",
    improve: "Improve the writing",
    continue: "Continue",
    ask: "Ask…",
    titles: { summarize: "Summary", translate: "Translation", improve: "Improved writing", continue: "Continuation", ask: "Answer" },
    sentTo: "The selected text is sent to {name} ({model}).",
    sentToLocal: "The selected text is sent to the model at {host} ({model}).",
    notConfigured: "Not set up yet: an administrator has to give a key in Administration › Plugins.",
    usage: "{used} of {limit} requests used today.",
    language: "Language",
    languageHint: "English, Deutsch, 日本語…",
    question: "Your question about the selection",
    questionHint: "What are the dates mentioned? Is the tone too formal?…",
    send: "Send",
    sendTranslate: "Translate",
    writing: "Writing…",
    stop: "Stop",
    replace: "Replace",
    insertBelow: "Insert below",
    insert: "Insert",
    retry: "Try again",
    discard: "Discard",
    close: "Close",
    stopped: "Stopped.",
    empty: "The model gave no answer.",
    escape: "Esc to close",
    chat: "AI assistant",
    chatHello: "Ask anything about this page: a summary, what is left to do, a draft to add…",
    chatHint: "Ask about this page…",
    chatSent: "This page is sent to {name} ({model}) with each question.",
    chatSentLocal: "This page is sent to the model at {host} ({model}) with each question.",
    chatCut: "Only the beginning of the page is sent ({max} characters).",
    insertPage: "Insert in the page",
    copy: "Copy",
    copied: "Copied",
    newChat: "New conversation",
    you: "You",
    s1: "Summarise this page",
    s2: "What is left to do?",
    s3: "Suggest a plan for this page",
    s4: "Write a conclusion",
    sentMetered: "The selected text is sent to the AI service at {host}.",
    chatSentMetered: "This page is sent to the AI service at {host} with each question.",
    review: "Before anything is sent, you see the model, its rate and the limit of the answer.",
    model: "Model",
    loadingModels: "Loading the models…",
    noModel: "No model is available to you on this page.",
    rate: "Rate per million tokens: {input} credits for input, {cachedInput} for cached input, {output} for output.",
    rateOwnKey: "This model uses a stored key. Its provider bills the owner of that key.",
    rateUnknown: "The AI service states no rate for this model.",
    answerLimit: "The answer has at most {n} tokens.",
    payer: "The owner of this page is charged.",
    stopCharge: "Stopping ends the text. The request may still be charged.",
    unfinished: "Unfinished answer",
    lost: "The connection was lost before the answer was complete.",
    checking: "Checking whether this request was charged…",
    check: "Check again",
    outcomes: {
      settled: "This request was charged.",
      canceled: "Nothing was charged for this request.",
      unresolved: "It isn't known yet whether this request was charged. Checking doesn't send the text again.",
      none: "The server has no record of sending this request.",
    },
    states: {
      missing: "no key stored",
      invalid: "key refused",
      exhausted: "key without quota",
      removed: "key removed",
      "key-unavailable": "key unavailable",
    },
  },
  fr: {
    menu: "IA",
    summarize: "Résumer",
    translate: "Traduire en…",
    improve: "Améliorer l'écriture",
    continue: "Continuer",
    ask: "Demander…",
    titles: { summarize: "Résumé", translate: "Traduction", improve: "Écriture améliorée", continue: "Suite", ask: "Réponse" },
    sentTo: "Le texte sélectionné est envoyé à {name} ({model}).",
    sentToLocal: "Le texte sélectionné est envoyé au modèle de {host} ({model}).",
    notConfigured: "Pas encore configuré : un administrateur doit donner une clé dans Administration › Plugins.",
    usage: "{used} demandes sur {limit} utilisées aujourd'hui.",
    language: "Langue",
    languageHint: "English, Deutsch, 日本語…",
    question: "Votre question sur la sélection",
    questionHint: "Quelles dates sont citées ? Le ton est-il trop formel ?…",
    send: "Envoyer",
    sendTranslate: "Traduire",
    writing: "Écriture…",
    stop: "Arrêter",
    replace: "Remplacer",
    insertBelow: "Insérer en dessous",
    insert: "Insérer",
    retry: "Réessayer",
    discard: "Ignorer",
    close: "Fermer",
    stopped: "Arrêté.",
    empty: "Le modèle n'a rien répondu.",
    escape: "Échap pour fermer",
    chat: "Assistant IA",
    chatHello: "Posez une question sur cette page : un résumé, ce qui reste à faire, un brouillon à ajouter…",
    chatHint: "Une question sur cette page…",
    chatSent: "Cette page est envoyée à {name} ({model}) avec chaque question.",
    chatSentLocal: "Cette page est envoyée au modèle de {host} ({model}) avec chaque question.",
    chatCut: "Seul le début de la page est envoyé ({max} caractères).",
    insertPage: "Insérer dans la page",
    copy: "Copier",
    copied: "Copié",
    newChat: "Nouvelle conversation",
    you: "Vous",
    s1: "Résume cette page",
    s2: "Qu'est-ce qui reste à faire ?",
    s3: "Propose un plan pour cette page",
    s4: "Écris une conclusion",
    sentMetered: "Le texte sélectionné est envoyé au service d'IA sur {host}.",
    chatSentMetered: "Cette page est envoyée au service d'IA sur {host} avec chaque question.",
    review: "Avant tout envoi, vous voyez le modèle, son tarif et la limite de la réponse.",
    model: "Modèle",
    loadingModels: "Chargement des modèles…",
    noModel: "Aucun modèle n'est disponible pour vous sur cette page.",
    rate: "Tarif par million de tokens : {input} crédits en entrée, {cachedInput} pour l'entrée en cache, {output} en sortie.",
    rateOwnKey: "Ce modèle utilise une clé enregistrée. Son fournisseur facture le propriétaire de cette clé.",
    rateUnknown: "Le service d'IA n'indique aucun tarif pour ce modèle.",
    answerLimit: "La réponse compte au plus {n} tokens.",
    payer: "C'est le propriétaire de cette page qui est débité.",
    stopCharge: "Arrêter met fin au texte. La demande peut tout de même être débitée.",
    unfinished: "Réponse inachevée",
    lost: "La connexion a été perdue avant la fin de la réponse.",
    checking: "Vérification du débit de cette demande…",
    check: "Vérifier à nouveau",
    outcomes: {
      settled: "Cette demande a été débitée.",
      canceled: "Rien n'a été débité pour cette demande.",
      unresolved: "On ne sait pas encore si cette demande a été débitée. Vérifier ne renvoie pas le texte.",
      none: "Le serveur n'a aucune trace de l'envoi de cette demande.",
    },
    states: {
      missing: "aucune clé enregistrée",
      invalid: "clé refusée",
      exhausted: "clé sans quota",
      removed: "clé supprimée",
      "key-unavailable": "clé indisponible",
    },
  },
  de: {
    menu: "KI",
    summarize: "Zusammenfassen",
    translate: "Übersetzen in…",
    improve: "Text verbessern",
    continue: "Fortsetzen",
    ask: "Fragen…",
    titles: { summarize: "Zusammenfassung", translate: "Übersetzung", improve: "Verbesserter Text", continue: "Fortsetzung", ask: "Antwort" },
    sentTo: "Der ausgewählte Text wird an {name} gesendet ({model}).",
    sentToLocal: "Der ausgewählte Text wird an das Modell unter {host} gesendet ({model}).",
    notConfigured: "Noch nicht eingerichtet: Unter Administration › Plugins muss ein Schlüssel eingegeben werden.",
    usage: "{used} von {limit} Anfragen heute verbraucht.",
    language: "Sprache",
    languageHint: "English, Français, 日本語…",
    question: "Ihre Frage zur Auswahl",
    questionHint: "Welche Daten werden genannt? Ist der Ton zu förmlich?…",
    send: "Senden",
    sendTranslate: "Übersetzen",
    writing: "Schreibt…",
    stop: "Stoppen",
    replace: "Ersetzen",
    insertBelow: "Darunter einfügen",
    insert: "Einfügen",
    retry: "Erneut versuchen",
    discard: "Verwerfen",
    close: "Schließen",
    stopped: "Gestoppt.",
    empty: "Das Modell hat nichts geantwortet.",
    escape: "Esc zum Schließen",
    chat: "KI-Assistent",
    chatHello: "Fragen Sie etwas zu dieser Seite: eine Zusammenfassung, was noch zu tun ist, einen Entwurf zum Einfügen…",
    chatHint: "Eine Frage zu dieser Seite…",
    chatSent: "Diese Seite wird mit jeder Frage an {name} gesendet ({model}).",
    chatSentLocal: "Diese Seite wird mit jeder Frage an das Modell unter {host} gesendet ({model}).",
    chatCut: "Nur der Anfang der Seite wird gesendet ({max} Zeichen).",
    insertPage: "In die Seite einfügen",
    copy: "Kopieren",
    copied: "Kopiert",
    newChat: "Neue Unterhaltung",
    you: "Sie",
    s1: "Fasse diese Seite zusammen",
    s2: "Was ist noch zu tun?",
    s3: "Schlage eine Gliederung für diese Seite vor",
    s4: "Schreibe ein Fazit",
    sentMetered: "Der ausgewählte Text wird an den KI-Dienst unter {host} gesendet.",
    chatSentMetered: "Diese Seite wird mit jeder Frage an den KI-Dienst unter {host} gesendet.",
    review: "Bevor etwas gesendet wird, sehen Sie das Modell, seinen Tarif und die Grenze der Antwort.",
    model: "Modell",
    loadingModels: "Modelle werden geladen…",
    noModel: "Auf dieser Seite steht Ihnen kein Modell zur Verfügung.",
    rate: "Tarif pro Million Token: {input} Credits für Eingabe, {cachedInput} für Eingabe aus dem Cache, {output} für Ausgabe.",
    rateOwnKey: "Dieses Modell nutzt einen gespeicherten Schlüssel. Sein Anbieter rechnet mit dem Eigentümer dieses Schlüssels ab.",
    rateUnknown: "Der KI-Dienst nennt für dieses Modell keinen Tarif.",
    answerLimit: "Die Antwort hat höchstens {n} Token.",
    payer: "Belastet wird, wem diese Seite gehört.",
    stopCharge: "Stoppen beendet den Text. Die Anfrage kann trotzdem berechnet werden.",
    unfinished: "Unvollständige Antwort",
    lost: "Die Verbindung ging verloren, bevor die Antwort vollständig war.",
    checking: "Es wird geprüft, ob diese Anfrage berechnet wurde…",
    check: "Erneut prüfen",
    outcomes: {
      settled: "Diese Anfrage wurde berechnet.",
      canceled: "Für diese Anfrage wurde nichts berechnet.",
      unresolved: "Ob diese Anfrage berechnet wurde, steht noch nicht fest. Beim Prüfen wird der Text nicht noch einmal gesendet.",
      none: "Der Server hat keinen Eintrag darüber, dass diese Anfrage gesendet wurde.",
    },
    states: {
      missing: "kein Schlüssel gespeichert",
      invalid: "Schlüssel abgelehnt",
      exhausted: "Schlüssel ohne Kontingent",
      removed: "Schlüssel entfernt",
      "key-unavailable": "Schlüssel nicht verfügbar",
    },
  },
  es: {
    menu: "IA",
    summarize: "Resumir",
    translate: "Traducir al…",
    improve: "Mejorar la redacción",
    continue: "Continuar",
    ask: "Preguntar…",
    titles: { summarize: "Resumen", translate: "Traducción", improve: "Redacción mejorada", continue: "Continuación", ask: "Respuesta" },
    sentTo: "El texto seleccionado se envía a {name} ({model}).",
    sentToLocal: "El texto seleccionado se envía al modelo de {host} ({model}).",
    notConfigured: "Aún no configurado: un administrador debe introducir una clave en Administración › Plugins.",
    usage: "{used} de {limit} solicitudes usadas hoy.",
    language: "Idioma",
    languageHint: "English, Deutsch, 日本語…",
    question: "Su pregunta sobre la selección",
    questionHint: "¿Qué fechas se mencionan? ¿Es el tono demasiado formal?…",
    send: "Enviar",
    sendTranslate: "Traducir",
    writing: "Escribiendo…",
    stop: "Detener",
    replace: "Reemplazar",
    insertBelow: "Insertar debajo",
    insert: "Insertar",
    retry: "Reintentar",
    discard: "Descartar",
    close: "Cerrar",
    stopped: "Detenido.",
    empty: "El modelo no respondió nada.",
    escape: "Esc para cerrar",
    chat: "Asistente de IA",
    chatHello: "Pregunte lo que quiera sobre esta página: un resumen, lo que queda por hacer, un borrador para añadir…",
    chatHint: "Una pregunta sobre esta página…",
    chatSent: "Esta página se envía a {name} ({model}) con cada pregunta.",
    chatSentLocal: "Esta página se envía al modelo de {host} ({model}) con cada pregunta.",
    chatCut: "Solo se envía el principio de la página ({max} caracteres).",
    insertPage: "Insertar en la página",
    copy: "Copiar",
    copied: "Copiado",
    newChat: "Nueva conversación",
    you: "Usted",
    s1: "Resume esta página",
    s2: "¿Qué queda por hacer?",
    s3: "Propón un esquema para esta página",
    s4: "Escribe una conclusión",
    sentMetered: "El texto seleccionado se envía al servicio de IA en {host}.",
    chatSentMetered: "Esta página se envía al servicio de IA en {host} con cada pregunta.",
    review: "Antes de enviar nada, verá el modelo, su tarifa y el límite de la respuesta.",
    model: "Modelo",
    loadingModels: "Cargando los modelos…",
    noModel: "No hay ningún modelo disponible para usted en esta página.",
    rate: "Tarifa por millón de tokens: {input} créditos de entrada, {cachedInput} de entrada en caché, {output} de salida.",
    rateOwnKey: "Este modelo usa una clave guardada. Su proveedor cobra al propietario de esa clave.",
    rateUnknown: "El servicio de IA no indica ninguna tarifa para este modelo.",
    answerLimit: "La respuesta tiene como máximo {n} tokens.",
    payer: "Se cobra al propietario de esta página.",
    stopCharge: "Detener termina el texto. Aun así, la solicitud puede cobrarse.",
    unfinished: "Respuesta incompleta",
    lost: "Se perdió la conexión antes de que la respuesta estuviera completa.",
    checking: "Comprobando si esta solicitud se cobró…",
    check: "Comprobar de nuevo",
    outcomes: {
      settled: "Esta solicitud se cobró.",
      canceled: "No se cobró nada por esta solicitud.",
      unresolved: "Todavía no se sabe si esta solicitud se cobró. Comprobarlo no vuelve a enviar el texto.",
      none: "El servidor no tiene constancia de haber enviado esta solicitud.",
    },
    states: {
      missing: "sin clave guardada",
      invalid: "clave rechazada",
      exhausted: "clave sin cuota",
      removed: "clave eliminada",
      "key-unavailable": "clave no disponible",
    },
  },
  it: {
    menu: "IA",
    summarize: "Riassumi",
    translate: "Traduci in…",
    improve: "Migliora la scrittura",
    continue: "Continua",
    ask: "Chiedi…",
    titles: { summarize: "Riassunto", translate: "Traduzione", improve: "Scrittura migliorata", continue: "Seguito", ask: "Risposta" },
    sentTo: "Il testo selezionato viene inviato a {name} ({model}).",
    sentToLocal: "Il testo selezionato viene inviato al modello su {host} ({model}).",
    notConfigured: "Non ancora configurato: un amministratore deve inserire una chiave in Amministrazione › Plugin.",
    usage: "{used} richieste su {limit} usate oggi.",
    language: "Lingua",
    languageHint: "English, Deutsch, 日本語…",
    question: "La tua domanda sulla selezione",
    questionHint: "Quali date sono citate? Il tono è troppo formale?…",
    send: "Invia",
    sendTranslate: "Traduci",
    writing: "Scrittura…",
    stop: "Interrompi",
    replace: "Sostituisci",
    insertBelow: "Inserisci sotto",
    insert: "Inserisci",
    retry: "Riprova",
    discard: "Scarta",
    close: "Chiudi",
    stopped: "Interrotto.",
    empty: "Il modello non ha risposto nulla.",
    escape: "Esc per chiudere",
    chat: "Assistente IA",
    chatHello: "Chiedi qualsiasi cosa su questa pagina: un riassunto, cosa resta da fare, una bozza da aggiungere…",
    chatHint: "Una domanda su questa pagina…",
    chatSent: "Questa pagina viene inviata a {name} ({model}) con ogni domanda.",
    chatSentLocal: "Questa pagina viene inviata al modello su {host} ({model}) con ogni domanda.",
    chatCut: "Viene inviato solo l'inizio della pagina ({max} caratteri).",
    insertPage: "Inserisci nella pagina",
    copy: "Copia",
    copied: "Copiato",
    newChat: "Nuova conversazione",
    you: "Tu",
    s1: "Riassumi questa pagina",
    s2: "Cosa resta da fare?",
    s3: "Proponi una struttura per questa pagina",
    s4: "Scrivi una conclusione",
    sentMetered: "Il testo selezionato viene inviato al servizio di IA su {host}.",
    chatSentMetered: "Questa pagina viene inviata al servizio di IA su {host} con ogni domanda.",
    review: "Prima di qualsiasi invio vedi il modello, la sua tariffa e il limite della risposta.",
    model: "Modello",
    loadingModels: "Caricamento dei modelli…",
    noModel: "Nessun modello è disponibile per te su questa pagina.",
    rate: "Tariffa per milione di token: {input} crediti in ingresso, {cachedInput} per l'ingresso in cache, {output} in uscita.",
    rateOwnKey: "Questo modello usa una chiave salvata. Il suo fornitore addebita al proprietario di quella chiave.",
    rateUnknown: "Il servizio di IA non indica alcuna tariffa per questo modello.",
    answerLimit: "La risposta ha al massimo {n} token.",
    payer: "L'addebito va al proprietario di questa pagina.",
    stopCharge: "Interrompere ferma il testo. La richiesta può comunque essere addebitata.",
    unfinished: "Risposta incompleta",
    lost: "La connessione si è interrotta prima che la risposta fosse completa.",
    checking: "Verifica dell'addebito di questa richiesta…",
    check: "Verifica di nuovo",
    outcomes: {
      settled: "Questa richiesta è stata addebitata.",
      canceled: "Per questa richiesta non è stato addebitato nulla.",
      unresolved: "Non si sa ancora se questa richiesta è stata addebitata. La verifica non invia di nuovo il testo.",
      none: "Il server non ha traccia dell'invio di questa richiesta.",
    },
    states: {
      missing: "nessuna chiave salvata",
      invalid: "chiave rifiutata",
      exhausted: "chiave senza quota",
      removed: "chiave rimossa",
      "key-unavailable": "chiave non disponibile",
    },
  },
};

/** Languages offered for a translation (any other may be typed). */
const LANGUAGES = ["en", "fr", "de", "es", "it", "pt", "nl", "pl", "sv", "da", "ro", "el", "tr", "ru", "uk", "ar", "he", "hi", "zh", "ja", "ko"];
const ERROR_MARK = "\u0000";
/** Longest page sent with a question (characters), as the server allows. */
const MAX_PAGE = 30000;
/** Conversations, per page, while the app is open. */
const chats = new Map();
const LAST_LANGUAGE = "nibloft-assistant-language";
const LAST_MODEL = "nibloft-assistant-model";

const CSS = `
.ai-panel { outline: none; }
.ai-head { display: flex; align-items: center; gap: 6px; font-weight: 600; margin-bottom: 6px; }
.ai-head .ai-state { font-weight: 400; color: #737373; font-size: 12px; }
.ai-answer p, .ai-answer ul, .ai-answer ol, .ai-answer blockquote { margin: 0 0 6px; }
.ai-answer ul { list-style: disc; padding-left: 22px; }
.ai-answer ol { list-style: decimal; padding-left: 22px; }
.ai-answer blockquote { border-left: 3px solid rgba(128,128,128,.4); padding-left: 10px; }
.ai-answer code { font-size: .9em; background: rgba(128,128,128,.15); border-radius: 4px; padding: 0 4px; }
.ai-answer .ai-h { font-weight: 600; }
.ai-answer { word-break: break-word; max-height: 50vh; overflow: auto; font-size: 15px; line-height: 1.6; }
.ai-answer:empty::before { content: "…"; color: #a3a3a3; }
.ai-error { color: #b91c1c; margin: 4px 0; }
.dark .ai-error { color: #f87171; }
.ai-form { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ai-form label { font-size: 12px; color: #737373; width: 100%; }
.ai-input { flex: 1; min-width: 180px; border: 1px solid rgba(128,128,128,.35); border-radius: 6px; padding: 5px 8px; font: inherit; background: transparent; color: inherit; }
.ai-input:focus { outline: 2px solid #8b5cf6; outline-offset: -1px; }
.ai-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
.ai-btn { border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; border-radius: 6px; padding: 4px 10px; font: inherit; font-size: 13px; cursor: pointer; }
.ai-btn:hover { background: rgba(128,128,128,.12); }
.ai-btn:disabled { opacity: .5; cursor: default; }
.ai-btn.ai-primary { background: #7c3aed; border-color: #7c3aed; color: #fff; }
.ai-btn.ai-primary:hover { background: #6d28d9; }
.ai-note { margin-top: 8px; font-size: 12px; color: #737373; display: flex; gap: 8px; justify-content: space-between; flex-wrap: wrap; }
.ai-model { width: 100%; margin: 4px 0; font-size: 12px; color: #737373; }
.ai-model select { font: inherit; color: inherit; background: transparent; border: 1px solid rgba(128,128,128,.35); border-radius: 6px; padding: 3px 6px; max-width: 100%; }
.ai-model p { margin: 4px 0 0; }
.ai-outcome { margin-top: 6px; font-size: 12px; color: #737373; }
.ai-outcome .ai-btn { font-size: 12px; padding: 1px 8px; margin-left: 6px; }
@keyframes ai-blink { 50% { opacity: 0; } }
.ai-cursor { display: inline-block; width: 7px; height: 1em; vertical-align: text-bottom; background: #8b5cf6; animation: ai-blink 1s steps(1) infinite; margin-left: 1px; }
@media (max-width: 640px) { .ai-btn { padding: 8px 12px; font-size: 14px; } .ai-answer { font-size: 16px; } }
.ai-chat { display: flex; flex-direction: column; height: 100%; font-size: 14px; }
.ai-chat-list { flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.ai-msg-user { align-self: flex-end; max-width: 85%; background: #7c3aed; color: #fff; border-radius: 14px 14px 4px 14px; padding: 6px 11px; white-space: pre-wrap; word-break: break-word; }
.ai-msg-bot { align-self: flex-start; max-width: 100%; }
.ai-msg-bot .ai-answer { font-size: 14px; max-height: none; overflow: visible; }
.ai-msg-bot .ai-state { color: #737373; font-size: 12px; }
.ai-msg-tools { display: flex; gap: 4px; margin-top: 4px; }
.ai-msg-tools .ai-btn { font-size: 12px; padding: 2px 8px; }
.ai-hello { color: #737373; margin-bottom: 4px; }
.ai-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.ai-chip { border: 1px solid rgba(124,58,237,.35); color: inherit; background: rgba(124,58,237,.06); border-radius: 999px; padding: 4px 10px; font: inherit; font-size: 13px; cursor: pointer; }
.ai-chip:hover { background: rgba(124,58,237,.14); }
.ai-chat-foot { border-top: 1px solid rgba(128,128,128,.2); padding: 8px 12px 10px; }
.ai-chat-form { display: flex; gap: 6px; align-items: flex-end; }
.ai-chat-form textarea { flex: 1; resize: none; max-height: 140px; min-height: 38px; }
.ai-chat-foot .ai-note { margin-top: 6px; }
@media (max-width: 640px) { .ai-chat { font-size: 16px; } .ai-chat-form textarea { font-size: 16px; } }
`;

/**
 * A light preview of the Markdown being written: headings, lists, quotes, bold, italics, code. Built as React elements
 * (never as HTML), so nothing the model writes can run in the page. The page gets real blocks once accepted.
 */
function preview(h, text) {
  const inline = (s, key) => {
    const out = [];
    const re = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;
    let last = 0;
    let m;
    let i = 0;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      const t = m[0];
      const k = `${key}-${i++}`;
      if (t.startsWith("**") || t.startsWith("__")) out.push(h("strong", { key: k }, t.slice(2, -2)));
      else if (t.startsWith("`")) out.push(h("code", { key: k }, t.slice(1, -1)));
      else out.push(h("em", { key: k }, t.slice(1, -1)));
      last = m.index + t.length;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  };
  const blocks = [];
  let list = null;
  const flush = () => {
    if (list) blocks.push(h(list.ordered ? "ol" : "ul", { key: `l${blocks.length}` }, list.items));
    list = null;
  };
  text.split("\n").forEach((line, n) => {
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      const ordered = !item[1];
      if (!list || list.ordered !== ordered) (flush(), (list = { ordered, items: [] }));
      list.items.push(h("li", { key: n }, inline(item[3], n)));
      return;
    }
    flush();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) blocks.push(h("p", { key: n, className: "ai-h" }, inline(heading[2], n)));
    else if (/^>\s?/.test(line)) blocks.push(h("blockquote", { key: n }, inline(line.replace(/^>\s?/, ""), n)));
    else if (line.trim()) blocks.push(h("p", { key: n }, inline(line, n)));
  });
  flush();
  return blocks;
}

const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));

const remembered = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const remember = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered: no matter.
  }
};

/** A new ID for each request a person makes (crypto.randomUUID is missing on plain http addresses). */
function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** Reads an answer sent as one JSON object per line. Without an `end` line, the connection was lost on the way. */
async function readPieces(res, onText) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return null;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const piece = JSON.parse(line);
      if (piece.end) return piece;
      if (piece.text) onText((text += piece.text));
    }
  }
}

export async function activate(nibloft) {
  const { React } = nibloft;
  const h = React.createElement;
  const T = TEXTS[nibloft.locale] ?? TEXTS.en;
  let info = null;
  const refresh = () =>
    nibloft
      .api("/info")
      .then((i) => (info = i))
      .catch(() => {});
  await refresh();

  if (!document.getElementById("nibloft-assistant-css")) {
    const style = document.createElement("style");
    style.id = "nibloft-assistant-css";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  const usageNote = () => (info.limit ? ` ${fill(T.usage, { used: info.used, limit: info.limit })}` : "");
  /** Where the text goes, said before anything is sent. */
  const destination = () => {
    if (!info) return null;
    if (info.metered) return `${fill(T.sentMetered, { host: info.host })} ${T.review}${usageNote()}`;
    if (!info.configured) return T.notConfigured;
    const where = fill(info.local ? T.sentToLocal : T.sentTo, { name: info.provider, host: info.host, model: info.model });
    return info.limit ? `${where} ${fill(T.usage, { used: info.used, limit: info.limit })}` : where;
  };

  const shown = (n) => {
    try {
      return new Intl.DisplayNames([nibloft.locale], { type: "language" }).of(n) ?? n;
    } catch {
      return n;
    }
  };
  const defaultLanguage = () => {
    try {
      const last = localStorage.getItem(LAST_LANGUAGE);
      if (last) return last;
    } catch {
      // No storage: the default below.
    }
    return shown(nibloft.locale === "en" ? "fr" : "en");
  };

  /** Reads the streamed answer; calls onText with all the text so far, and returns { text, error }. */
  async function stream(body, signal, onText) {
    const res = await nibloft.fetch("/run", { method: "POST", body, signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let all = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      all += decoder.decode(value, { stream: true });
      const cut = all.indexOf(ERROR_MARK);
      onText(cut >= 0 ? all.slice(0, cut) : all);
    }
    all += decoder.decode();
    const cut = all.indexOf(ERROR_MARK);
    return cut >= 0 ? { text: all.slice(0, cut), error: all.slice(cut + 1) } : { text: all, error: null };
  }

  // --- The server's own AI provider (info.metered) ---

  /** The models of the page's owner. Nothing is sent before one of them is on screen with its rate and limit. */
  function useModels(pageId) {
    const [state, setState] = React.useState({ loading: true });
    const [chosen, setChosen] = React.useState(() => remembered(LAST_MODEL));
    const load = () => {
      setState({ loading: true });
      nibloft.api("/models", { method: "POST", body: { pageId } }).then(
        ({ models }) => setState({ models }),
        (e) => setState({ error: e instanceof Error ? e.message : String(e) }),
      );
    };
    React.useEffect(() => {
      if (info?.metered) load();
    }, [pageId]);
    const usable = (state.models ?? []).filter((m) => m.availability === "available");
    return {
      ...state,
      load,
      model: usable.find((m) => m.id === chosen) ?? usable[0] ?? null,
      choose: (id) => {
        setChosen(id);
        remember(LAST_MODEL, id);
      },
    };
  }

  /** The model that will answer, what it costs and how long the answer may get. */
  function modelBox(models, disabled) {
    const { model } = models;
    const number = (n) => n.toLocaleString(nibloft.locale);
    let body;
    if (models.loading) body = h("span", { role: "status" }, T.loadingModels);
    else if (models.error) {
      body = h(
        React.Fragment,
        null,
        h("div", { className: "ai-error", role: "alert" }, models.error),
        h("button", { type: "button", className: "ai-btn", onClick: models.load }, T.retry),
      );
    } else {
      const rate = model?.rate;
      body = h(
        React.Fragment,
        null,
        models.models.length > 0 &&
          h(
            "label",
            null,
            `${T.model} `,
            h(
              "select",
              { value: model?.id ?? "", disabled, onChange: (e) => models.choose(e.target.value) },
              !model && h("option", { value: "" }, "—"),
              models.models.map((m) =>
                h(
                  "option",
                  { key: m.id, value: m.id, disabled: m.availability !== "available" },
                  m.availability === "available" ? m.id : `${m.id} (${T.states[m.availability] ?? m.availability})`,
                ),
              ),
            ),
          ),
        !model
          ? h("p", null, T.noModel)
          : h(
              "p",
              { "data-assistant-rate": "" },
              [
                rate
                  ? `${fill(T.rate, { input: number(rate.input), cachedInput: number(rate.cachedInput), output: number(rate.output) })} ${T.payer}`
                  : model.mode === "own-key"
                    ? T.rateOwnKey
                    : `${T.rateUnknown} ${T.payer}`,
                fill(T.answerLimit, { n: number(model.outputLimit) }),
              ].join(" "),
            ),
      );
    }
    return h("div", { className: "ai-model" }, body);
  }

  /**
   * Sends one request with the model, rate and limit on screen, under an ID of its own, and never again. The result
   * says whether the answer is complete; `requestId` is set when it may have been charged without one.
   */
  async function askMetered(path, body, model, signal, onText) {
    const requestId = newRequestId();
    let text = "";
    try {
      const res = await nibloft.fetch(path, {
        method: "POST",
        signal,
        body: { ...body, requestId, model: model.id, rateId: model.rate?.id ?? null, outputLimit: model.outputLimit },
      });
      const last = await readPieces(res, (all) => onText((text = all)));
      if (last?.end === "complete") return { text, error: text.trim() ? null : T.empty };
      return { text, error: last?.message ?? T.lost, unfinished: true, requestId, status: last?.status ?? null };
    } catch (e) {
      if (signal.aborted) return { text, error: null, stopped: true, unfinished: true, requestId, status: null };
      const status = typeof e?.status === "number" ? e.status : null;
      // A refusal below 500 was never sent. After anything else, only the server can tell.
      if (status && status < 500) return { text, error: e.message };
      return { text, error: status === null ? T.lost : e.message, unfinished: true, requestId, status: null };
    }
  }

  /** What became of a request without a complete answer. Asking never sends the text again. */
  function Outcome({ pageId, requestId, known }) {
    const [status, setStatus] = React.useState(known ?? null);
    const check = async () => {
      setStatus(null);
      try {
        setStatus((await nibloft.api("/status", { method: "POST", body: { pageId, requestId } })).status);
      } catch (e) {
        setStatus(e?.status === 404 ? "none" : "unresolved");
      }
    };
    React.useEffect(() => {
      if (known) return;
      // The server needs a moment to notice that the connection is gone.
      const timer = setTimeout(check, 1500);
      return () => clearTimeout(timer);
    }, []);
    return h(
      "div",
      { className: "ai-outcome", role: "status" },
      status === null ? T.checking : T.outcomes[status],
      status === "unresolved" && h("button", { type: "button", className: "ai-btn", onClick: check }, T.check),
    );
  }

  function Suggestion({ ctx, panel, action }) {
    const metered = !!info?.metered;
    const needs = action === "translate" ? "language" : action === "ask" ? "question" : null;
    const [phase, setPhase] = React.useState(needs || metered ? "input" : "running");
    const [last, setLast] = React.useState(null);
    const models = useModels(ctx.pageId);
    const [value, setValue] = React.useState(needs === "language" ? defaultLanguage() : "");
    const [answer, setAnswer] = React.useState("");
    const [error, setError] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const controller = React.useRef(null);
    const root = React.useRef(null);
    const input = React.useRef(null);

    const run = React.useCallback(
      async (extra) => {
        controller.current?.abort();
        const c = new AbortController();
        controller.current = c;
        setPhase("running");
        setAnswer("");
        setError(null);
        if (metered) {
          const result = await askMetered("/run", { action, text: ctx.text, pageId: ctx.pageId, ...extra }, extra.model, c.signal, setAnswer);
          if (controller.current !== c) return;
          controller.current = null;
          setAnswer(result.text);
          setError(result.stopped ? T.stopped : result.error);
          setLast(result);
          setPhase("done");
          void refresh();
          return;
        }
        try {
          const result = await stream({ action, text: ctx.text, pageId: ctx.pageId, ...extra }, c.signal, setAnswer);
          if (c.signal.aborted) return;
          setAnswer(result.text);
          setError(result.error ?? (result.text.trim() ? null : T.empty));
        } catch (e) {
          if (c.signal.aborted) return;
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          if (controller.current === c) controller.current = null;
          void refresh();
        }
        setPhase("done");
      },
      [action, ctx],
    );
    const extra = () => (needs === "language" ? { language: value.trim() } : needs === "question" ? { question: value.trim() } : {});

    React.useEffect(() => {
      if (!needs && !metered) void run({});
      (input.current ?? root.current)?.focus({ preventScroll: true });
      return () => {
        controller.current?.abort();
        controller.current = null;
      };
    }, []);
    // Once written, the main button takes the keyboard (Enter accepts, Esc discards), but not for half an answer.
    React.useEffect(() => {
      if (phase === "done" && !last?.unfinished) root.current?.querySelector(".ai-primary")?.focus({ preventScroll: true });
    }, [phase]);

    const submit = (e) => {
      e?.preventDefault();
      if ((needs && !value.trim()) || (metered && !models.model)) return;
      if (needs === "language") {
        try {
          localStorage.setItem(LAST_LANGUAGE, value.trim());
        } catch {
          // Not remembered: no matter.
        }
      }
      void run(metered ? { ...extra(), model: models.model } : extra());
    };
    /** Another answer is another charge: the model and its current rate are shown again first. */
    const again = () => {
      if (!metered) return void run(extra());
      models.load();
      setLast(null);
      setError(null);
      setPhase("input");
    };
    const stop = () => {
      controller.current?.abort();
      if (metered) return;
      controller.current = null;
      setError(answer.trim() ? null : T.stopped);
      setPhase("done");
    };
    /** Puts the answer in the page, as blocks (lists, headings…) when the server can read its Markdown. */
    const put = async (how) => {
      setBusy(true);
      let content = answer.trim();
      try {
        const res = await nibloft.api("/content", { method: "POST", body: { text: content } });
        if (Array.isArray(res.content) && res.content.length) content = res.content;
      } catch {
        // Plain text then.
      }
      if (panel.open) panel[how](content);
    };

    const title = T.titles[action] + (action === "translate" && phase !== "input" && value.trim() ? ` · ${value.trim()}` : "");
    const head = h(
      "div",
      { className: "ai-head" },
      h("span", { "aria-hidden": true }, "✨"),
      h("span", null, title),
      phase === "running" && h("span", { className: "ai-state", role: "status" }, T.writing),
      phase === "done" && last?.unfinished && h("span", { className: "ai-state" }, T.unfinished),
    );

    let bodyPart;
    if (phase === "input") {
      bodyPart = h(
        "form",
        { className: "ai-form", onSubmit: submit },
        needs && h("label", { htmlFor: "ai-input" }, needs === "language" ? T.language : T.question),
        !needs
          ? null
          : needs === "language"
            ? h(
                React.Fragment,
                null,
                h("input", {
                  id: "ai-input",
                  ref: input,
                  className: "ai-input",
                  list: "ai-languages",
                  value,
                  placeholder: T.languageHint,
                  onChange: (e) => setValue(e.target.value),
                  onFocus: (e) => e.target.select(),
                  autoComplete: "off",
                }),
                h(
                  "datalist",
                  { id: "ai-languages" },
                  LANGUAGES.map((l) => h("option", { key: l, value: shown(l) })),
                ),
              )
            : h("input", {
                id: "ai-input",
                ref: input,
                className: "ai-input",
                value,
                placeholder: T.questionHint,
                onChange: (e) => setValue(e.target.value),
                autoComplete: "off",
              }),
        metered && modelBox(models, false),
        h(
          "button",
          { type: "submit", className: "ai-btn ai-primary", disabled: (needs && !value.trim()) || (metered && !models.model) },
          needs === "language" ? T.sendTranslate : T.send,
        ),
        h("button", { type: "button", className: "ai-btn", onClick: () => panel.close() }, T.close),
      );
    } else {
      const answerBox = h(
        "div",
        { className: "ai-answer", "aria-live": "polite" },
        preview(h, answer),
        phase === "running" && h("span", { className: "ai-cursor", "aria-hidden": true }),
      );
      const ok = phase === "done" && answer.trim() && !busy;
      const buttons =
        phase === "running"
          ? [h("button", { key: "stop", type: "button", className: "ai-btn", onClick: stop }, T.stop)]
          : action === "continue"
            ? [
                h("button", { key: "insert", type: "button", className: "ai-btn ai-primary", disabled: !ok, onClick: () => put("insertAfter") }, T.insert),
                h("button", { key: "retry", type: "button", className: "ai-btn", onClick: again }, T.retry),
                h("button", { key: "discard", type: "button", className: "ai-btn", onClick: () => panel.close() }, T.discard),
              ]
            : action === "improve" || action === "translate"
              ? [
                  h("button", { key: "replace", type: "button", className: "ai-btn ai-primary", disabled: !ok, onClick: () => put("replace") }, T.replace),
                  h("button", { key: "below", type: "button", className: "ai-btn", disabled: !ok, onClick: () => put("insertBelow") }, T.insertBelow),
                  h("button", { key: "retry", type: "button", className: "ai-btn", onClick: again }, T.retry),
                  h("button", { key: "discard", type: "button", className: "ai-btn", onClick: () => panel.close() }, T.discard),
                ]
              : [
                  h(
                    "button",
                    { key: "below", type: "button", className: "ai-btn ai-primary", disabled: !ok, onClick: () => put("insertBelow") },
                    T.insertBelow,
                  ),
                  h("button", { key: "replace", type: "button", className: "ai-btn", disabled: !ok, onClick: () => put("replace") }, T.replace),
                  h("button", { key: "retry", type: "button", className: "ai-btn", onClick: again }, T.retry),
                  h("button", { key: "discard", type: "button", className: "ai-btn", onClick: () => panel.close() }, T.discard),
                ];
      bodyPart = h(
        React.Fragment,
        null,
        (answer || phase === "running") && answerBox,
        error && h("div", { className: "ai-error", role: "alert" }, error),
        phase === "done" && last?.requestId && h(Outcome, { key: last.requestId, pageId: ctx.pageId, requestId: last.requestId, known: last.status }),
        metered && phase === "running" && h("div", { className: "ai-outcome" }, T.stopCharge),
        h("div", { className: "ai-actions" }, buttons),
      );
    }
    return h(
      "div",
      { className: "ai-panel", ref: root, tabIndex: -1, "data-assistant": action },
      head,
      bodyPart,
      h("div", { className: "ai-note" }, h("span", null, destination()), h("span", null, T.escape)),
    );
  }

  /** The chat of the round button: questions about the page open, answers to insert in it. */
  function Chat({ ctx }) {
    const [messages, setMessages] = React.useState(() => chats.get(ctx.pageId) ?? []);
    const [draft, setDraft] = React.useState("");
    const [running, setRunning] = React.useState(false);
    const [copied, setCopied] = React.useState(-1);
    const controller = React.useRef(null);
    const list = React.useRef(null);
    const box = React.useRef(null);
    const metered = !!info?.metered;
    const models = useModels(ctx.pageId);
    const ready = metered ? !!models.model : !!info?.configured;

    React.useEffect(() => {
      chats.set(ctx.pageId, messages);
      list.current?.scrollTo({ top: list.current.scrollHeight });
    }, [messages]);
    React.useEffect(() => {
      box.current?.focus({ preventScroll: true });
      return () => controller.current?.abort();
    }, []);

    const pageText = () => ctx.text();
    const ask = async (question) => {
      const q = question.trim();
      if (!q || running || (metered && !models.model)) return;
      const history = [...messages.filter((m) => !m.error), { role: "user", content: q }];
      setMessages([...messages, { role: "user", content: q }, { role: "assistant", content: "", pending: true }]);
      setDraft("");
      setRunning(true);
      const c = new AbortController();
      controller.current = c;
      const update = (patch) =>
        setMessages((all) => {
          const next = all.slice();
          next[next.length - 1] = { ...next[next.length - 1], ...patch };
          return next;
        });
      const body = {
        pageId: ctx.pageId,
        title: ctx.title(),
        text: pageText().slice(0, MAX_PAGE),
        messages: history.map(({ role, content }) => ({ role, content })),
      };
      if (metered) {
        const { text, ...result } = await askMetered("/chat", body, models.model, c.signal, (content) => update({ content }));
        update({ ...result, content: text, pending: false });
        if (controller.current === c) controller.current = null;
        setRunning(false);
        // The rate or the choice of models may be what was refused.
        if (result.error) models.load();
        void refresh();
        return;
      }
      try {
        const res = await nibloft.fetch("/chat", {
          method: "POST",
          signal: c.signal,
          body,
        });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let all = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          all += decoder.decode(value, { stream: true });
          const cut = all.indexOf(ERROR_MARK);
          update({ content: cut >= 0 ? all.slice(0, cut) : all });
        }
        const cut = all.indexOf(ERROR_MARK);
        const text = cut >= 0 ? all.slice(0, cut) : all;
        update({ content: text, pending: false, error: cut >= 0 ? all.slice(cut + 1) : text.trim() ? null : T.empty });
      } catch (e) {
        if (c.signal.aborted) update({ pending: false, error: null, stopped: true });
        else update({ pending: false, error: e instanceof Error ? e.message : String(e) });
      } finally {
        if (controller.current === c) controller.current = null;
        setRunning(false);
        void refresh();
      }
    };
    const insert = async (text) => {
      let content = text.trim();
      try {
        const res = await nibloft.api("/content", { method: "POST", body: { text: content } });
        if (Array.isArray(res.content) && res.content.length) content = res.content;
      } catch {
        // Plain text then.
      }
      ctx.insert(content);
    };
    const copy = async (text, i) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(i);
        setTimeout(() => setCopied(-1), 1500);
      } catch {
        // No clipboard here.
      }
    };

    const note = !info?.configured
      ? T.notConfigured
      : (metered
          ? fill(T.chatSentMetered, { host: info.host })
          : fill(info.local ? T.chatSentLocal : T.chatSent, { name: info.provider, host: info.host, model: info.model })) +
        usageNote() +
        (pageText().length > MAX_PAGE ? ` ${fill(T.chatCut, { max: MAX_PAGE.toLocaleString(nibloft.locale) })}` : "");

    return h(
      "div",
      { className: "ai-chat", "data-assistant-chat": "" },
      h(
        "div",
        { className: "ai-chat-list", ref: list, "aria-live": "polite" },
        !messages.length &&
          h(
            React.Fragment,
            null,
            h("div", { className: "ai-hello" }, T.chatHello),
            h(
              "div",
              { className: "ai-chips" },
              [T.s1, T.s2, T.s3, T.s4].map((s) =>
                h("button", { key: s, type: "button", className: "ai-chip", disabled: metered && !ready, onClick: () => ask(s) }, s),
              ),
            ),
          ),
        messages.map((m, i) =>
          m.role === "user"
            ? h("div", { key: i, className: "ai-msg-user", "aria-label": T.you }, m.content)
            : h(
                "div",
                { key: i, className: "ai-msg-bot" },
                h("div", { className: "ai-answer" }, preview(h, m.content), m.pending && h("span", { className: "ai-cursor", "aria-hidden": true })),
                m.unfinished && h("div", { className: "ai-state" }, T.unfinished),
                m.stopped && h("div", { className: "ai-state" }, T.stopped),
                m.error && h("div", { className: "ai-error", role: "alert" }, m.error),
                m.requestId && h(Outcome, { key: m.requestId, pageId: ctx.pageId, requestId: m.requestId, known: m.status }),
                !m.pending &&
                  m.content.trim() &&
                  h(
                    "div",
                    { className: "ai-msg-tools" },
                    ctx.canEdit && h("button", { type: "button", className: "ai-btn", onClick: () => insert(m.content) }, T.insertPage),
                    h("button", { type: "button", className: "ai-btn", onClick: () => copy(m.content, i) }, copied === i ? T.copied : T.copy),
                  ),
              ),
        ),
      ),
      h(
        "div",
        { className: "ai-chat-foot" },
        metered && modelBox(models, running),
        metered && running && h("div", { className: "ai-outcome" }, T.stopCharge),
        h(
          "form",
          {
            className: "ai-chat-form",
            onSubmit: (e) => {
              e.preventDefault();
              void ask(draft);
            },
          },
          h("textarea", {
            ref: box,
            className: "ai-input",
            rows: 1,
            value: draft,
            placeholder: T.chatHint,
            "aria-label": T.chatHint,
            onChange: (e) => {
              setDraft(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
            },
            onKeyDown: (e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(draft);
              }
            },
          }),
          running
            ? h("button", { type: "button", className: "ai-btn", onClick: () => controller.current?.abort() }, T.stop)
            : h("button", { type: "submit", className: "ai-btn ai-primary", disabled: !draft.trim() || !ready }, T.send),
        ),
        h(
          "div",
          { className: "ai-note" },
          h("span", null, note),
          messages.length > 0 &&
            !running &&
            h("button", { type: "button", className: "ai-btn", style: { fontSize: 12, padding: "1px 8px" }, onClick: () => setMessages([]) }, T.newChat),
        ),
      ),
    );
  }

  nibloft.registerPagePanel({
    label: T.chat,
    icon: "✨",
    visible: () => !!info?.available,
    render: (ctx) => h(Chat, { key: ctx.pageId, ctx }),
  });

  const entry = (id, icon) => ({
    id,
    icon,
    label: T[id],
    run: (ctx) => {
      ctx.showPanel((panel) => h(Suggestion, { ctx, panel, action: id }));
    },
  });

  nibloft.registerSelectionMenu({
    label: T.menu,
    icon: "✨",
    visible: () => !!info?.available,
    note: destination,
    actions: [entry("summarize", "📝"), entry("translate", "🌐"), entry("improve", "✍️"), entry("continue", "➡️"), entry("ask", "💬")],
  });
}
