import Foundation

enum PACMerge {
    private struct InvalidRules: LocalizedError {
        let errorDescription: String?

        init(_ message: String) {
            errorDescription = message
        }
    }

    private struct DomainArray {
        let values: [String]
        let insertionIndex: String.Index

        static func read(_ name: String, from script: String) throws -> DomainArray {
            let pattern = #"(?m)^[ \t]*var[ \t]+"# + name + #"[ \t]*=[ \t]*(\[[^\r\n]*\])[ \t]*;"#
            let expression = try NSRegularExpression(pattern: pattern)
            let matches = expression.matches(in: script, range: NSRange(script.startIndex..., in: script))
            guard matches.count == 1, let match = matches.first,
                  let array = Range(match.range(at: 1), in: script),
                  let domains = try? JSONDecoder().decode([String].self, from: Data(script[array].utf8)) else {
                throw InvalidRules("无法识别 PAC 规则数组 \(name)。")
            }
            return DomainArray(values: domains, insertionIndex: script.index(before: array.upperBound))
        }

        func insertion(for domains: [String]) -> String {
            let separator = values.isEmpty ? "" : ", "
            return separator + domains.map { "\"\($0)\"" }.joined(separator: ", ")
        }
    }

    static func merge(base: String, supplement: String) throws -> (script: String, directAdded: Int, proxyAdded: Int) {
        let direct = try DomainArray.read("directDomainSuffixes", from: base)
        let proxy = try DomainArray.read("proxyDomainSuffixes", from: base)
        let baseDirectExact = Set(try DomainArray.read("directDomainExacts", from: base).values)
        let baseProxyExact = Set(try DomainArray.read("proxyDomainExacts", from: base).values)
        let baseDirect = Set(direct.values)
        let baseProxy = Set(proxy.values)

        let extraDirect = try supplementalDomains("directDomains", from: supplement)
        let extraProxy = try supplementalDomains("domainsUsingProxy", from: supplement)
        let extraLocal = try supplementalDomains("localTlds", from: supplement, localTLDs: true)

        // The base tests proxy rules first, so only its effective direct rules need protection.
        let baseDirectProtected = baseDirect.filter { !covered($0, by: baseProxy) }
        let baseExactProtected = baseDirectExact.filter { !baseProxyExact.contains($0) && !covered($0, by: baseProxy) }
        let directCandidates = extraDirect.union(extraLocal).filter {
            !covered($0, by: baseDirect) && !covered($0, by: baseProxy)
        }
        // In the supplement, direct domains take precedence over proxy, then local TLDs.
        let proxyCandidates = extraProxy.filter { domain in
            !covered(domain, by: baseProxy)
                && !overlaps(domain, suffixes: baseDirectProtected)
                && !baseExactProtected.contains(where: { isWithin($0, suffix: domain) })
                && !overlaps(domain, suffixes: extraDirect)
        }
        let directAdditions = removeCoveredDescendants(directCandidates)
        let proxyAdditions = removeCoveredDescendants(proxyCandidates)

        var insertions: [(index: String.Index, text: String)] = []
        if !directAdditions.isEmpty {
            insertions.append((direct.insertionIndex, direct.insertion(for: directAdditions)))
        }
        if !proxyAdditions.isEmpty {
            insertions.append((proxy.insertionIndex, proxy.insertion(for: proxyAdditions)))
        }
        var result = ""
        result.reserveCapacity(base.utf8.count)
        var cursor = base.startIndex
        for insertion in insertions.sorted(by: { $0.index < $1.index }) {
            result += base[cursor..<insertion.index]
            result += insertion.text
            cursor = insertion.index
        }
        result += base[cursor...]
        return (result, directAdditions.count, proxyAdditions.count)
    }

    private static func supplementalDomains(_ name: String, from script: String, localTLDs: Bool = false) throws -> Set<String> {
        let values = try DomainArray.read(name, from: script).values
        return try Set(values.map { value in
            let domain = localTLDs && value.hasPrefix(".") ? String(value.dropFirst()) : value
            let valid = domain.range(of: #"\A[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\z"#,
                                     options: .regularExpression) != nil
            guard valid, domain.utf8.count <= 253,
                  !localTLDs || (value.hasPrefix(".") && !domain.contains(".")) else {
                throw InvalidRules("PAC 数组 \(name) 包含无效域名。")
            }
            return domain.lowercased()
        })
    }

    private static func covered(_ domain: String, by suffixes: Set<String>) -> Bool {
        var candidate = domain[...]
        while !suffixes.contains(String(candidate)) {
            guard let dot = candidate.firstIndex(of: ".") else { return false }
            candidate = candidate[candidate.index(after: dot)...]
        }
        return true
    }

    private static func isWithin(_ domain: String, suffix: String) -> Bool {
        domain == suffix || domain.hasSuffix("." + suffix)
    }

    private static func overlaps(_ domain: String, suffixes: Set<String>) -> Bool {
        covered(domain, by: suffixes) || suffixes.contains { isWithin($0, suffix: domain) }
    }

    private static func removeCoveredDescendants(_ domains: Set<String>) -> [String] {
        domains.filter { domain in
            guard let dot = domain.firstIndex(of: ".") else { return true }
            return !covered(String(domain[domain.index(after: dot)...]), by: domains)
        }.sorted()
    }
}
