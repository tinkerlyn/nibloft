import Expo
import UIKit

@MainActor
enum WorkspaceSceneState {
  private static let activityType = "com.nibloft.workspace-state"
  private static let activationType = "com.nibloft.workspace-window"
  private static let accountField = "account"
  private static let snapshotField = "snapshot"
  private static let pickerField = "accountPicker"
  private static var retainedAccounts: Set<String>?

  static func retain(_ accounts: [String]) {
    if retainedAccounts != Set(accounts) { SidebarPreferences().retain(accounts) }
    retainedAccounts = Set(accounts)
    removeLegacyDefaults()
    for session in UIApplication.shared.openSessions {
      if let account = account(session), !accounts.contains(account) {
        remove(from: session)
        // Keep only the route so this window opens at the picker after the account ends.
        let activity = NSUserActivity(activityType: activityType)
        activity.addUserInfoEntries(from: [pickerField: true])
        session.stateRestorationActivity = activity
      }
    }
  }

  static func removeLegacyDefaults() {
    // The old shell stored window state in defaults. Scene activities now own that state.
    let defaults = UserDefaults.standard
    for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("nibloft.sidebar.") {
      defaults.removeObject(forKey: key)
    }
  }

  static func account(_ session: UISceneSession) -> String? {
    guard let activity = session.stateRestorationActivity, activity.activityType == activityType else { return nil }
    return activity.userInfo?[accountField] as? String
  }

  static func initialAccount(_ session: UISceneSession) -> String? {
    if let activity = session.stateRestorationActivity, activity.activityType == activityType, activity.userInfo?[pickerField] as? Bool == true {
      return ""
    }
    return account(session)
  }

  static func newWindowAccount(from options: UIScene.ConnectionOptions) -> String? {
    options.userActivities.first { $0.activityType == activationType }?.userInfo?[accountField] as? String
  }

  static func openWindow(account: String) {
    var request = UISceneSessionActivationRequest(role: .windowApplication)
    // Send only the account with the activation request so the new scene starts with fresh tabs.
    let activity = NSUserActivity(activityType: activationType)
    activity.addUserInfoEntries(from: [accountField: account])
    request.userActivity = activity
    UIApplication.shared.activateSceneSession(for: request)
  }

  static func snapshot(_ session: UISceneSession, for account: String) -> String? {
    guard self.account(session) == account else { return nil }
    return session.stateRestorationActivity?.userInfo?[snapshotField] as? String
  }

  static func save(_ snapshot: String, account: String, in session: UISceneSession) {
    guard retainedAccounts?.contains(account) != false, self.snapshot(session, for: account) != snapshot else { return }
    let activity = NSUserActivity(activityType: activityType)
    activity.addUserInfoEntries(from: [accountField: account, snapshotField: snapshot])
    // Scene restoration owns persistence and discards the activity when the window is closed.
    session.stateRestorationActivity = activity
  }

  static func remove(from session: UISceneSession) {
    session.stateRestorationActivity?.invalidate()
    session.stateRestorationActivity = nil
  }
}

@objc(NibloftSceneDelegate)
public final class NibloftSceneDelegate: ExpoAppSceneDelegate {
  private var restoredAccount: String?

  public override var initialProperties: [AnyHashable: Any]? {
    restoredAccount.map { ["restoredAccount": $0] }
  }

  public override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    // Supply the account before Expo starts this window's React Native surface.
    WorkspaceSceneState.removeLegacyDefaults()
    restoredAccount = WorkspaceSceneState.initialAccount(session) ?? WorkspaceSceneState.newWindowAccount(from: connectionOptions)
    super.scene(scene, willConnectTo: session, options: connectionOptions)
  }

  // Expo still starts a React Native surface for each window. UIKit asks for that window's last snapshot.
  public func stateRestorationActivity(for scene: UIScene) -> NSUserActivity? {
    scene.session.stateRestorationActivity
  }
}
