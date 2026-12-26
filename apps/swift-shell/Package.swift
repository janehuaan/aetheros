// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "SwiftShell",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "SwiftShell",
            path: "Sources/SwiftShell"
        ),
        .testTarget(
            name: "SwiftShellTests",
            dependencies: ["SwiftShell"],
            path: "Tests/SwiftShellTests"
        ),
    ]
)
