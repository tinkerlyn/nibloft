import { currentLocale, type Locale } from "@nibloft/shared";

const messages = {
  en: "Reconnect and verify your access to open this content. Pending edits are kept on this device.",
  de: "Stelle die Verbindung wieder her und bestätige deinen Zugriff, um diesen Inhalt zu öffnen. Ausstehende Änderungen bleiben auf diesem Gerät.",
  es: "Vuelve a conectarte y verifica tu acceso para abrir este contenido. Los cambios pendientes se conservan en este dispositivo.",
  fr: "Reconnectez-vous et vérifiez votre accès pour ouvrir ce contenu. Les modifications en attente restent sur cet appareil.",
  it: "Riconnettiti e verifica il tuo accesso per aprire questo contenuto. Le modifiche in sospeso restano su questo dispositivo.",
} satisfies Record<Locale, string>;

export const offlineAccessMessage = () => messages[currentLocale()];

const signOutMessages = {
  en: "Sign out? Pending edits stay on this device until you can verify access again.",
  de: "Abmelden? Ausstehende Änderungen bleiben auf diesem Gerät, bis du deinen Zugriff erneut bestätigst.",
  es: "¿Cerrar sesión? Los cambios pendientes se conservan en este dispositivo hasta que vuelvas a verificar tu acceso.",
  fr: "Se déconnecter ? Les modifications en attente restent sur cet appareil jusqu’à ce que vous puissiez vérifier à nouveau votre accès.",
  it: "Vuoi uscire? Le modifiche in sospeso restano su questo dispositivo finché non verifichi di nuovo il tuo accesso.",
} satisfies Record<Locale, string>;

export const signOutAccessMessage = () => signOutMessages[currentLocale()];
