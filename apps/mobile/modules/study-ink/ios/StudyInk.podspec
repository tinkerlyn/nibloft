Pod::Spec.new do |s|
  s.name           = 'StudyInk'
  s.version        = '0.1.0'
  s.summary        = 'Native PencilKit surfaces for Nibloft'
  s.homepage       = 'https://github.com/tinkerlyn/nibloft'
  s.license        = { :type => 'AGPL-3.0-only' }
  s.author         = 'Tinkerlyn'
  s.platform       = :ios, '26.0'
  s.source         = { :git => 'https://github.com/tinkerlyn/nibloft.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'PDFKit', 'PencilKit'
  s.source_files   = '*.swift'
  s.resource_bundles = { 'StudyInkResources' => ['Resources/*'] }
end
