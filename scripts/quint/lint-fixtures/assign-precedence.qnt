// Fixture for `node scripts/quint/quint-ci.mjs lint`: every line the lint must flag carries a
// `quint-lint-expect: <rule>` mark; every other assignment here must stay unflagged.
module assignPrecedence {
  var x: bool
  var y: int
  pure val A = true

  action init = all { x' = false, y' = 0 }
  action helper = y' = y + 1

  // ---- the trap: the right-hand side is split off the assignment ----
  action andSplit = x' = A and y > 0 // quint-lint-expect: assign-conj
  action orSplit = all {
    x' = A // quint-lint-expect: assign-conj
      or y > 0,
    y' = y,
  }
  action impliesSplit = all { x' = A implies y > 0, y' = y } // quint-lint-expect: assign-conj
  action iffSplit = all { x' = y > 0 iff A, y' = y } // quint-lint-expect: assign-conj
  action midChain = all {
    y > 1 and x' = A and y > 0, // quint-lint-expect: assign-conj
    y' = y,
  }
  action partialParens = all { x' = (y > 0) and A, y' = y } // quint-lint-expect: assign-conj
  action openParenAfter = all { x' = A and (y > 0 or A), y' = y } // quint-lint-expect: assign-conj
  // A parameter's or a let's effect carries an unconstrained update variable: still a plain value.
  action paramFollower(d: bool): bool = all { x' = x or d, y' = y } // quint-lint-expect: assign-conj
  action letFollower = {
    val v = y > 0
    all { x' = x or v, y' = y } // quint-lint-expect: assign-conj
  }
  action elseSwallows = all { x' = if (y > 0) A else false and y > 1, y' = y } // quint-lint-expect: assign-else
  action elseChain = all {
    x' = if (y > 0) A // quint-lint-expect: assign-else
      else if (y < 0) false
      else A or y > 1,
    y' = y,
  }

  // ---- not the trap ----
  action guardFirst = y > 0 and x' = A
  action parenthesized = all { x' = (A and y > 0), y' = y }
  action parenthesizedMultiline = all {
    x' = (
      A
        or y > 0
    ),
    y' = y,
  }
  action twoAssignments = x' = A and y' = 1
  action assignThenAction = x' = A and helper
  action closedGroup = all { (y > 1 and x' = A) and y > 0, y' = y }
  action blockAnd = and { x' = A, y > 0, y' = y }
  action elseParenthesized = all { x' = if (y > 0) A else (false and y > 1), y' = y }
  action wholeIfParenthesized = all { x' = (if (y > 0) A else false) or false, y' = y } // quint-lint-expect: assign-conj
  action allowedGuardAfter = all {
    // quint-lint: allow-assign-conj (fixture: a reviewed guard written after the assignment)
    x' = A and y > 0,
    y' = y,
  }
  action allowNeedsReason = all {
    x' = A and y > 0, // quint-lint: allow-assign-conj () quint-lint-expect: assign-conj
    y' = y,
  }

}
