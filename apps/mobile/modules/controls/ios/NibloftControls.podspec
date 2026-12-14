Pod::Spec.new do |s|
  s.name           = 'NibloftControls'
  s.version        = '0.1.0'
  s.summary        = 'UIKit controls (segmented control, menu button, stepper, search field) for Nibloft on iPad'
  s.description    = s.summary
  s.homepage       = 'https://github.com/tinkerlyn/nibloft'
  s.license        = { :type => 'AGPL-3.0-only' }
  s.author         = 'Tinkerlyn'
  s.platform       = :ios, '26.0'
  s.source         = { :git => 'https://github.com/tinkerlyn/nibloft.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '*.swift'
end
