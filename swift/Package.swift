// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "AppleMusicLibrary",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/raycast/extensions-swift-tools.git", from: "1.0.4"),
    ],
    targets: [
        .executableTarget(
            name: "AppleMusicLibrary",
            dependencies: [
                .product(name: "RaycastSwiftMacros", package: "extensions-swift-tools"),
                .product(name: "RaycastSwiftPlugin", package: "extensions-swift-tools"),
                .product(name: "RaycastTypeScriptPlugin", package: "extensions-swift-tools"),
            ],
            linkerSettings: [
                // (WebKit on the dev-only auth command, etc.) auto-link from
                // their `import`. NaturalLanguage was linked for the long-gone
                // NLTagger subsystem and is imported by nothing now.
            ]
        ),
        .testTarget(
            name: "AppleMusicLibraryTests",
            dependencies: ["AppleMusicLibrary"]
        ),
    ]
)
