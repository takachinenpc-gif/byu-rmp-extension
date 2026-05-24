// Background service worker
// Proxies RateMyProfessors GraphQL requests, bypassing the page's CSP.

const RMP_URL = "https://www.ratemyprofessors.com/graphql";
const RMP_HEADERS = {
  "Content-Type": "application/json",
  Authorization: "Basic dGVzdDp0ZXN0",
};

// Hardcoded BYU school IDs from ratemyprofessors.com/school/<id>
// Provo: /school/135, Idaho: /school/1754, Hawaii: /school/136
const BYU_CAMPUSES = [
  { id: btoa("School-135"),  label: null,         name: "BYU Provo"  },
  { id: btoa("School-1754"), label: "BYU-Idaho",  name: "BYU Idaho"  },
  { id: btoa("School-136"),  label: "BYU-Hawaii", name: "BYU Hawaii" },
];

const TEACHER_FIELDS = `
  id firstName lastName avgRating numRatings
  avgDifficulty wouldTakeAgainPercent department
  school { name }
`;

const TEACHER_QUERY = `
  query SearchTeachers($text: String!, $schoolID: ID!) {
    newSearch {
      teachers(query: { text: $text, schoolID: $schoolID }, first: 5) {
        edges { node { ${TEACHER_FIELDS} } }
      }
    }
  }
`;

const TEACHER_QUERY_GLOBAL = `
  query SearchTeachersGlobal($text: String!) {
    newSearch {
      teachers(query: { text: $text }, first: 8) {
        edges { node { ${TEACHER_FIELDS} } }
      }
    }
  }
`;

async function rmpFetch(body, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(RMP_URL, {
        method: "POST",
        headers: RMP_HEADERS,
        body: JSON.stringify(body),
      });
      const json = await resp.json();
      return json;
    } catch (err) {
      if (attempt === retries) throw err;
      // Brief pause before retry (service worker may have just woken up)
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
}

async function searchTeacher(name, schoolID) {
  const json = await rmpFetch({ query: TEACHER_QUERY, variables: { text: name, schoolID } });
  const edges = json?.data?.newSearch?.teachers?.edges ?? [];
  return { json, edges };
}

async function searchTeacherGlobal(name) {
  const json = await rmpFetch({ query: TEACHER_QUERY_GLOBAL, variables: { text: name } });
  const edges = json?.data?.newSearch?.teachers?.edges ?? [];
  return { json, edges };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "CLEAR_CACHE") {
    // Nothing to clear anymore (IDs are hardcoded), but keep for localStorage
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type !== "RMP_FETCH") return false;

  (async () => {
    try {
      let finalJson = null;
      let campusLabel = null;

      for (const campus of BYU_CAMPUSES) {
        const { json, edges } = await searchTeacher(msg.name, campus.id);
        if (edges.length > 0) {
          finalJson = json;
          campusLabel = campus.label; // null = Provo (no label shown)
          console.log(`[BYU-RMP] Found "${msg.name}" at ${campus.name}`);
          break;
        }
      }

      // Not found at any BYU campus — try a global search as last resort
      if (!finalJson) {
        const { json, edges } = await searchTeacherGlobal(msg.name);
        finalJson = json;
        if (edges.length > 0) {
          // Pick best name match and label with that school
          const nameLower = msg.name.toLowerCase();
          const parts = msg.name.trim().split(/\s+/);
          const searchLast = parts[parts.length - 1].toLowerCase();

          let bestNode = null;
          // Exact full name match first
          for (const { node } of edges) {
            if (!node) continue;
            if (`${node.firstName} ${node.lastName}`.toLowerCase() === nameLower) {
              bestNode = node; break;
            }
          }
          // Same last name fallback
          if (!bestNode) {
            const byLast = edges
              .map(({ node }) => node)
              .filter((n) => n && n.lastName.toLowerCase() === searchLast)
              .sort((a, b) => (b.numRatings || 0) - (a.numRatings || 0));
            if (byLast.length) bestNode = byLast[0];
          }

          if (bestNode?.school?.name) {
            campusLabel = bestNode.school.name;
            console.log(`[BYU-RMP] Global fallback: found "${msg.name}" at ${campusLabel}`);
          }
        }
      }

      sendResponse({ ok: true, json: finalJson, campusLabel });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();

  return true;
});


chrome.runtime.onInstalled.addListener(() => {
  console.log("[BYU-RMP] Installed. Using hardcoded BYU school IDs.");
});
