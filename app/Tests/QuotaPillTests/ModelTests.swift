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
             "detail": "$7.50 spent - no limit"},
            {"id": "credits", "label": "Credits", "usedPct": 99,
             "creditBalance": true, "detail": "$0.10/$10.00"}
          ]
        }
        """#
        let report = try JSONDecoder().decode(HarnessReport.self, from: Data(json.utf8))
        #expect(report.worstPct == 30)
        #expect(report.windows[1].usedPct == nil)
        #expect(report.windows[1].detail == "$7.50 spent - no limit")
        #expect(report.windows[1].level == nil)
        #expect(report.windows[2].level == .normal)
    }

    @Test func returnsNoHeadlinePercentageForBalancesAlone() throws {
        let json = #"""
        {
          "harness": "cursor", "name": "Cursor", "short": "CU", "status": "ok",
          "windows": [
            {"id": "credits", "label": "Credits", "usedPct": 99, "creditBalance": true}
          ]
        }
        """#
        let report = try JSONDecoder().decode(HarnessReport.self, from: Data(json.utf8))
        #expect(report.worstPct == nil)
    }

    @Test func returnsNoHeadlinePercentageForUnlimitedSpendAlone() throws {
        let json = #"""
        {
          "harness": "cursor", "name": "Cursor", "short": "CU", "status": "ok",
          "windows": [{"id": "extra", "label": "Extra", "usedPct": null}]
        }
        """#
        let report = try JSONDecoder().decode(HarnessReport.self, from: Data(json.utf8))
        #expect(report.worstPct == nil)
    }

    @Test func cappedExtraKeepsItsHeadlineAndWarningLevels() throws {
        for pct in [80, 95] {
            let json = """
            {
              "harness": "cursor", "name": "Cursor", "short": "CU", "status": "ok",
              "windows": [
                {"id": "plan", "label": "Plan", "usedPct": 30},
                {"id": "extra", "label": "Extra", "usedPct": \(pct)},
                {"id": "credits", "label": "Credits", "usedPct": 100, "creditBalance": true}
              ]
            }
            """
            let report = try JSONDecoder().decode(HarnessReport.self, from: Data(json.utf8))
            #expect(report.worstPct == Double(pct))
            #expect(report.windows[1].level == (pct == 80 ? .warn : .critical))
            #expect(report.windows[2].level == .normal)
        }
    }
}
