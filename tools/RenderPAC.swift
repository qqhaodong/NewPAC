import Foundation

@main
struct RenderPAC {
    static func main() throws {
        let paths = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath: $0) }
        guard paths.count == 3 else {
            FileHandle.standardError.write(Data("用法为 newpac-render <cn-pac> <gfw-pac> <输出文件>\n".utf8))
            exit(2)
        }
        let base = try String(contentsOf: paths[0], encoding: .utf8)
        let supplement = try String(contentsOf: paths[1], encoding: .utf8)
        let result = try PACMerge.merge(base: base, supplement: supplement)
        try Data(result.script.utf8).write(to: paths[2], options: .atomic)
    }
}
