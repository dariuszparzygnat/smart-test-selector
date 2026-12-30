// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Probe",
    platforms: [.macOS(.v14)],
    products: [.library(name: "Probe", targets: ["Probe"])],
    targets: [.target(name: "Probe"), .testTarget(name: "ProbeTests", dependencies: ["Probe"])]
)
