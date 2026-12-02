import Foundation
import Testing
@testable import QuotaPill

struct ModelTests {
    @Test func decodesUnlimitedSpendAndExcludesBalancesFromTheHeadline() throws {
        let json = #"""
        {
          "harness": "cursor", "name": "Cursor", "short": "CU", "status": "ok",
          "windows": [
            {"id": "plan", "label": "Plan", "usedPct": 30},
            {"id": "extra", "label": "Extra", "usedPct": null,
             "informational": true, "detail": "$7.50 spent - no limit"},
            {"id": "credits", "label": "Credits", "usedPct": 99,
             "informational": true, "detail": "$0.10/$10.00"}
          ]
        }
        """#
        let report = try JSONDecoder().decode(HarnessReport.self, from: Data(json.utf8))
        #expect(report.worstPct == 30)
        #expect(report.windows[1].usedPct == nil)
        #expect(report.windows[1].detail == "$7.50 spent - no limit")
    }

    @Test func returnsNoHeadlinePercentageForBalancesAlone() throws {
        let json = #"""
        {
          "harness": "cursor", "name": "Cursor", "short": "CU", "status": "ok",
          "windows": [
            {"id": "credits", "label": "Credits", "usedPct": 99, "informational": true}
          ]
        }
        """#
        let report = try JSONDecoder().decode(HarnessReport.self, from: Data(json.utf8))
        #expect(report.worstPct == nil)
    }
}
