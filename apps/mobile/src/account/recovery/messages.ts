import { type Locale } from "../../reuse/i18n";

const en = {
  title: "Keep your unsent work?",
  body: "Export a copy before removing this account’s data from this iPad.",
  export: "Export unsent work",
  discard: "Discard unsent work",
  confirm: "Permanently discard unsent work?",
  warning: "This deletes the unsent work from this iPad. You can’t undo it.",
  cancel: "Go back",
  later: "Decide later",
  signOut: "Sign out of this account",
  failed: "The operation didn’t finish. Try again.",
  summary: "Nibloft unsent work. The JSON below contains the commands that still need your attention.",
  lockedTitle: "Some unsent work is locked",
  lockedBody:
    "This account was permanently deleted. This iPad still holds unsent work it can’t confirm access to, so you can’t open, copy or export that work. You can leave it locked, or erase it from this iPad.",
  noAccessBody:
    "This iPad can’t confirm that you still have access to some of your unsent work. You can’t open, copy, export or discard that work, and it stays on this iPad. It unlocks only when the server confirms that you may open it. If you still have access, signing in to this account again may unlock it.",
  exportOther: "Export other unsent work",
  nothingToExport: "There is no other unsent work to export.",
  exportIncomplete:
    "The export is incomplete. Some unsent work or files are missing from it because they’re locked, unfinished, can’t be exported, read or copied, or are no longer on this iPad. Exporting didn’t remove anything.",
  exportWithheld: "Nothing was exported. This iPad still holds unsent work or unfinished files for this account that can’t be exported. Nothing was removed.",
  removing: "Removing this account’s data from this iPad.",
  removed: "This account’s data was removed from this iPad.",
  keepLocked: "Keep locked",
  erase: "Erase from this iPad…",
  eraseTitle: "Permanently erase this account’s data?",
  eraseWarning:
    "This erases everything this iPad still holds for the account below: the locked work, and any other unsent work you haven’t exported. You can’t undo it. Other accounts on this iPad stay as they are, and nothing changes on the server.",
  eraseConfirm: "Erase permanently",
};

export const recoveryMessages = {
  en,
  fr: {
    title: "Conserver vos modifications non envoyées ?",
    body: "Exportez une copie avant d’effacer les données de ce compte sur cet iPad.",
    export: "Exporter les modifications",
    discard: "Supprimer les modifications",
    confirm: "Supprimer définitivement les modifications non envoyées ?",
    warning: "Les modifications seront effacées de cet iPad. Cette action est irréversible.",
    cancel: "Retour",
    later: "Décider plus tard",
    signOut: "Se déconnecter de ce compte",
    failed: "L’opération a échoué. Réessayez.",
    summary: "Modifications Nibloft non envoyées. Le fichier JSON ci-dessous contient les commandes à vérifier.",
    lockedTitle: "Certaines modifications non envoyées sont verrouillées",
    lockedBody:
      "Ce compte a été définitivement supprimé. Cet iPad conserve encore des modifications non envoyées dont il ne peut pas confirmer l’accès : vous ne pouvez ni les ouvrir, ni les copier, ni les exporter. Vous pouvez les laisser verrouillées ou les effacer de cet iPad.",
    noAccessBody:
      "Cet iPad ne peut pas confirmer que vous avez encore accès à certaines de vos modifications non envoyées. Vous ne pouvez ni les ouvrir, ni les copier, ni les exporter, ni les supprimer, et elles restent sur cet iPad. Elles ne seront déverrouillées que si le serveur confirme que vous pouvez les ouvrir. Si vous y avez encore accès, vous reconnecter à ce compte peut les déverrouiller.",
    exportOther: "Exporter les autres modifications",
    nothingToExport: "Il n’y a pas d’autres modifications non envoyées à exporter.",
    exportIncomplete:
      "L’export est incomplet. Certaines modifications ou certains fichiers non envoyés n’y figurent pas, car ils sont verrouillés, incomplets, ne peuvent pas être exportés, lus ou copiés, ou ne se trouvent plus sur cet iPad. L’export n’a rien supprimé.",
    exportWithheld:
      "Rien n’a été exporté. Cet iPad conserve encore, pour ce compte, des modifications non envoyées ou des fichiers incomplets qui ne peuvent pas être exportés. Rien n’a été supprimé.",
    removing: "Les données de ce compte sont en cours de suppression sur cet iPad.",
    removed: "Les données de ce compte ont été supprimées de cet iPad.",
    keepLocked: "Laisser verrouillé",
    erase: "Effacer de cet iPad…",
    eraseTitle: "Effacer définitivement les données de ce compte ?",
    eraseWarning:
      "Tout ce que cet iPad conserve encore pour le compte ci-dessous sera effacé : les modifications verrouillées et toutes les autres modifications non envoyées que vous n’avez pas exportées. Cette action est irréversible. Les autres comptes de cet iPad restent inchangés et rien ne change sur le serveur.",
    eraseConfirm: "Effacer définitivement",
  },
  de: {
    title: "Nicht gesendete Änderungen behalten?",
    body: "Exportiere eine Kopie, bevor du die Daten dieses Kontos von diesem iPad entfernst.",
    export: "Änderungen exportieren",
    discard: "Änderungen verwerfen",
    confirm: "Nicht gesendete Änderungen endgültig verwerfen?",
    warning: "Die Änderungen werden von diesem iPad gelöscht. Das lässt sich nicht rückgängig machen.",
    cancel: "Zurück",
    later: "Später entscheiden",
    signOut: "Von diesem Konto abmelden",
    failed: "Der Vorgang ist fehlgeschlagen. Versuche es erneut.",
    summary: "Nicht gesendete Nibloft-Änderungen. Die folgenden JSON-Daten enthalten die Befehle, die du prüfen solltest.",
    lockedTitle: "Einige nicht gesendete Änderungen sind gesperrt",
    lockedBody:
      "Dieses Konto wurde endgültig gelöscht. Auf diesem iPad sind noch nicht gesendete Änderungen gespeichert, für die sich der Zugriff nicht bestätigen lässt. Du kannst sie weder öffnen noch kopieren oder exportieren. Du kannst sie gesperrt lassen oder von diesem iPad löschen.",
    noAccessBody:
      "Dieses iPad kann nicht bestätigen, dass du noch Zugriff auf einige deiner nicht gesendeten Änderungen hast. Du kannst sie weder öffnen noch kopieren, exportieren oder verwerfen, und sie bleiben auf diesem iPad. Sie werden erst entsperrt, wenn der Server bestätigt, dass du sie öffnen darfst. Wenn du noch Zugriff hast, kann eine erneute Anmeldung bei diesem Konto sie entsperren.",
    exportOther: "Andere Änderungen exportieren",
    nothingToExport: "Es gibt keine anderen nicht gesendeten Änderungen, die du exportieren kannst.",
    exportIncomplete:
      "Der Export ist unvollständig. Einige nicht gesendete Änderungen oder Dateien fehlen darin, weil sie gesperrt oder unvollständig sind, sich nicht exportieren, lesen oder kopieren lassen oder nicht mehr auf diesem iPad sind. Durch den Export wurde nichts gelöscht.",
    exportWithheld:
      "Es wurde nichts exportiert. Auf diesem iPad sind für dieses Konto noch nicht gesendete Änderungen oder unvollständige Dateien gespeichert, die sich nicht exportieren lassen. Es wurde nichts gelöscht.",
    removing: "Die Daten dieses Kontos werden von diesem iPad entfernt.",
    removed: "Die Daten dieses Kontos wurden von diesem iPad entfernt.",
    keepLocked: "Gesperrt lassen",
    erase: "Von diesem iPad löschen …",
    eraseTitle: "Daten dieses Kontos endgültig löschen?",
    eraseWarning:
      "Damit wird alles gelöscht, was dieses iPad noch für das unten genannte Konto speichert: die gesperrten Änderungen und alle anderen nicht gesendeten Änderungen, die du nicht exportiert hast. Das lässt sich nicht rückgängig machen. Andere Konten auf diesem iPad bleiben unverändert, und auf dem Server ändert sich nichts.",
    eraseConfirm: "Endgültig löschen",
  },
  es: {
    title: "¿Conservar los cambios sin enviar?",
    body: "Exporta una copia antes de eliminar los datos de esta cuenta del iPad.",
    export: "Exportar los cambios",
    discard: "Descartar los cambios",
    confirm: "¿Descartar los cambios sin enviar de forma permanente?",
    warning: "Los cambios se eliminarán de este iPad. Esta acción no se puede deshacer.",
    cancel: "Volver",
    later: "Decidir más tarde",
    signOut: "Cerrar sesión en esta cuenta",
    failed: "No se pudo completar la operación. Inténtalo de nuevo.",
    summary: "Cambios de Nibloft sin enviar. El JSON a continuación contiene los comandos pendientes de revisión.",
    lockedTitle: "Algunos cambios sin enviar están bloqueados",
    lockedBody:
      "Esta cuenta se eliminó de forma permanente. Este iPad aún guarda cambios sin enviar cuyo acceso no puede confirmar, así que no puedes abrirlos, copiarlos ni exportarlos. Puedes dejarlos bloqueados o borrarlos de este iPad.",
    noAccessBody:
      "Este iPad no puede confirmar que aún tengas acceso a algunos de tus cambios sin enviar. No puedes abrirlos, copiarlos, exportarlos ni descartarlos, y permanecen en este iPad. Solo se desbloquean cuando el servidor confirma que puedes abrirlos. Si aún tienes acceso, volver a iniciar sesión en esta cuenta puede desbloquearlos.",
    exportOther: "Exportar los demás cambios",
    nothingToExport: "No hay otros cambios sin enviar que se puedan exportar.",
    exportIncomplete:
      "La exportación está incompleta. Faltan algunos cambios o archivos sin enviar porque están bloqueados o incompletos, no se pueden exportar, leer ni copiar, o ya no están en este iPad. La exportación no ha borrado nada.",
    exportWithheld:
      "No se ha exportado nada. Este iPad aún guarda cambios sin enviar o archivos incompletos de esta cuenta que no se pueden exportar. No se ha borrado nada.",
    removing: "Se están quitando los datos de esta cuenta de este iPad.",
    removed: "Se han quitado los datos de esta cuenta de este iPad.",
    keepLocked: "Dejar bloqueado",
    erase: "Borrar de este iPad…",
    eraseTitle: "¿Borrar de forma permanente los datos de esta cuenta?",
    eraseWarning:
      "Se borrará todo lo que este iPad aún guarda de la cuenta indicada abajo: los cambios bloqueados y cualquier otro cambio sin enviar que no hayas exportado. Esta acción no se puede deshacer. Las demás cuentas de este iPad no cambian y nada cambia en el servidor.",
    eraseConfirm: "Borrar permanentemente",
  },
  it: {
    title: "Conservare le modifiche non inviate?",
    body: "Esporta una copia prima di rimuovere i dati di questo account dall’iPad.",
    export: "Esporta le modifiche",
    discard: "Elimina le modifiche",
    confirm: "Eliminare definitivamente le modifiche non inviate?",
    warning: "Le modifiche saranno rimosse da questo iPad. L’operazione è irreversibile.",
    cancel: "Indietro",
    later: "Decidi più tardi",
    signOut: "Esci da questo account",
    failed: "Non è stato possibile completare l’operazione. Riprova.",
    summary: "Modifiche Nibloft non inviate. Il JSON qui sotto contiene i comandi da controllare.",
    lockedTitle: "Alcune modifiche non inviate sono bloccate",
    lockedBody:
      "Questo account è stato eliminato definitivamente. Questo iPad conserva ancora modifiche non inviate di cui non può confermare l’accesso: non puoi aprirle, copiarle o esportarle. Puoi lasciarle bloccate o cancellarle da questo iPad.",
    noAccessBody:
      "Questo iPad non può confermare che hai ancora accesso ad alcune delle tue modifiche non inviate. Non puoi aprirle, copiarle, esportarle o eliminarle, e restano su questo iPad. Si sbloccano solo quando il server conferma che puoi aprirle. Se hai ancora accesso, accedere di nuovo a questo account può sbloccarle.",
    exportOther: "Esporta le altre modifiche",
    nothingToExport: "Non ci sono altre modifiche non inviate da esportare.",
    exportIncomplete:
      "L’esportazione è incompleta. Mancano alcune modifiche o alcuni file non inviati perché sono bloccati o incompleti, non si possono esportare, leggere o copiare, oppure non sono più su questo iPad. L’esportazione non ha rimosso nulla.",
    exportWithheld:
      "Non è stato esportato nulla. Questo iPad conserva ancora, per questo account, modifiche non inviate o file incompleti che non si possono esportare. Non è stato rimosso nulla.",
    removing: "È in corso la rimozione dei dati di questo account da questo iPad.",
    removed: "I dati di questo account sono stati rimossi da questo iPad.",
    keepLocked: "Lascia bloccato",
    erase: "Cancella da questo iPad…",
    eraseTitle: "Cancellare definitivamente i dati di questo account?",
    eraseWarning:
      "Verrà cancellato tutto ciò che questo iPad conserva ancora per l’account indicato sotto: le modifiche bloccate e tutte le altre modifiche non inviate che non hai esportato. L’operazione è irreversibile. Gli altri account su questo iPad restano invariati e sul server non cambia nulla.",
    eraseConfirm: "Cancella definitivamente",
  },
} satisfies Record<Locale, typeof en>;
