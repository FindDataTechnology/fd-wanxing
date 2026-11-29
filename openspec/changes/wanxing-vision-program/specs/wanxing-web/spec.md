# Spec Delta

## MODIFIED Requirements

### Requirement: The intro page carries pricing and an about statement

The intro surface SHALL state the billing model with the **actual** published rate caliber —
the per-minute/turn rate as configured in the billing plane — and an operator/about statement
consistent with the footer, in a location below the landing's live readouts and agent cards
rather than ahead of them. The intro SHALL NOT satisfy this by stating that rates are
unpublished. The same caliber SHALL be carried by the docs view, and both surfaces SHALL name
the billing plane as the authoritative settlement source, so an evaluator reading either
surface can determine what serving costs without contacting operations.

#### Scenario: A visitor evaluates cost

- **WHEN** a visitor reads the intro page or the docs page
- **THEN** both show the same published per-minute rate caliber and point to the billing plane as the settlement authority, so the visitor can determine what serving costs without leaving the site

#### Scenario: pricing does not lead the landing

- **WHEN** a visitor lands on `#/` and reads the first viewport
- **THEN** they meet live readouts and real agent cards before any pricing table

#### Scenario: The unpublished escape hatch is gone

- **WHEN** any billing-caliber surface renders
- **THEN** it does not fall back to 「费率未公开刊列」 as the answer

#### Scenario: The caliber stays sourced, not invented

- **WHEN** the published rate is rendered
- **THEN** its value traces to the billing plane configuration (or a server-delivered caliber carrying the billing-plane link) rather than being hard-coded in the web bundle
