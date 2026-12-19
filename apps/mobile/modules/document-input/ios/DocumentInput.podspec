Pod::Spec.new do |s|
  s.name           = 'DocumentInput'
  s.version        = '0.1.0'
  s.summary        = 'TextKit input for Nibloft on iPad'
  s.description    = s.summary
  s.homepage       = 'https://github.com/tinkerlyn/nibloft'
  s.license        = { :type => 'AGPL-3.0-only' }
  s.author         = 'Tinkerlyn'
  s.platform       = :ios, '26.0'
  s.source         = { :git => 'https://github.com/tinkerlyn/nibloft.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '*.swift'
  # Compiles the scripted input check into Release for measuring on an iPad. Set the same variable for app.config.ts.
  if ENV['NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE'] == 'true'
    s.pod_target_xcconfig = { 'SWIFT_ACTIVE_COMPILATION_CONDITIONS' => '$(inherited) NIBLOFT_DOCUMENT_INPUT_PROTOTYPE' }
  end
end
