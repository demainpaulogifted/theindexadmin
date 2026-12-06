import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";

export const runtime = "nodejs";

const DEFAULT_REWARD_KOBO = 5000;
const DEFAULT_MAX_COMPLETIONS = 1000;

function getServiceSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY);

  if (!url || !key) {
    throw new Error("Server configuration is incomplete: SUPABASE_SERVICE_ROLE_KEY is required.");
  }

  return createSupabaseClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function verifySuperAdmin() {
  const sessionSupabase = await createSessionClient();

  const {
    data: { user },
    error: userError,
  } = await sessionSupabase.auth.getUser();

  if (userError || !user) {
    return { authorized: false, status: 401, error: "You must be signed in to publish articles." };
  }

  const { data: admin, error: adminError } = await sessionSupabase
    .from("admin_users")
    .select("id,user_id,role,active")
    .eq("user_id", user.id)
    .eq("active", true)
    .maybeSingle();

  if (adminError) {
    console.error("Publish admin verification failed:", adminError.message);
    return { authorized: false, status: 500, error: "Could not verify administrator permissions." };
  }

  if (!admin || admin.role !== "SUPER_ADMIN") {
    return { authorized: false, status: 403, error: "Only an active SUPER_ADMIN can publish articles." };
  }

  return { authorized: true };
}

async function syncArticleToGitHub(supabase, post) {
  const token = process.env.GITHUB_CONTENT_TOKEN;
  if (!token) throw new Error("GITHUB_CONTENT_TOKEN is not configured.");

  const owner = process.env.GITHUB_CONTENT_OWNER || "demainpaulogifted";
  const repo = process.env.GITHUB_CONTENT_REPO || "theindexpub";
  const branch = process.env.GITHUB_CONTENT_BRANCH || "main";

  const { data: relations, error: relationError } = await supabase
    .from("post_categories")
    .select("category_id")
    .eq("post_id", post.id);

  if (relationError) throw relationError;

  const categoryIds = (relations || []).map((item) => item.category_id);
  let categories = [];

  if (categoryIds.length) {
    const { data, error } = await supabase
      .from("categories")
      .select("id,name,slug,parent_id,description")
      .in("id", categoryIds);

    if (error) throw error;
    categories = data || [];
  }

  if (!post.slug) throw new Error("Article slug is missing.");

  const article = {
    id: post.id,
    slug: post.slug,
    title: post.title,
    status: post.status,
    excerpt: post.excerpt || "",
    content_html: post.content_html || "",
    featured_image: post.featured_image || null,
    featured_image_alt: post.featured_image_alt || "",
    brands: Array.isArray(post.brands) ? post.brands : [],
    seo_title: post.seo_title || null,
    meta_description: post.meta_description || null,
    canonical_url: post.canonical_url || null,
    no_index: post.no_index === true,
    author_id: post.author_id || null,
    created_at: post.created_at || null,
    updated_at: post.updated_at || new Date().toISOString(),
    published_at: post.published_at || new Date().toISOString(),
    scheduled_at: post.scheduled_at || null,
    category_ids: categoryIds,
    categories,
  };

  const filePath = `content/articles/${post.slug}.json`;
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}`;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const existingResponse = await fetch(
    `${apiUrl}?ref=${encodeURIComponent(branch)}`,
    { headers, cache: "no-store" }
  );

  let sha;

  if (existingResponse.status === 200) {
    sha = (await existingResponse.json()).sha;
  } else if (existingResponse.status !== 404) {
    throw new Error(`GitHub could not check the article file (HTTP ${existingResponse.status}).`);
  }

  const response = await fetch(apiUrl, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: `Publish article: ${post.title}`,
      content: Buffer.from(JSON.stringify(article, null, 2), "utf8").toString("base64"),
      branch,
      ...(sha ? { sha } : {}),
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    console.error("GitHub article sync error:", response.status, detail);
    throw new Error(`GitHub could not save the article (HTTP ${response.status}).`);
  }

  return { synced: true, file: filePath, branch };
}

export async function POST(request, { params }) {
  try {
    const authorization = await verifySuperAdmin();

    if (!authorization.authorized) {
      return NextResponse.json(
        { success: false, error: authorization.error },
        { status: authorization.status }
      );
    }

    const { id } = await params;
    if (!id) {
      return NextResponse.json({ success: false, error: "Post ID is required." }, { status: 400 });
    }

    const supabase = getServiceSupabase();

    const { data: post, error: fetchError } = await supabase
      .from("posts")
      .select("*")
      .eq("id", id)
      .single();

    if (fetchError || !post) {
      return NextResponse.json({ success: false, error: "Article not found." }, { status: 404 });
    }

    const publishedAt = post.published_at || new Date().toISOString();

    const { data: updatedPost, error: updateError } = await supabase
      .from("posts")
      .update({ status: "PUBLISHED", published_at: publishedAt })
      .eq("id", id)
      .select("*")
      .single();

    if (updateError) throw updateError;

    const articleUrl = `https://theindex.name.ng/article/${encodeURIComponent(updatedPost.slug)}`;

    let githubSynced = false;
    let githubFile = null;
    let githubBranch = null;
    let githubWarning = null;

    try {
      const githubResult = await syncArticleToGitHub(supabase, updatedPost);
      githubSynced = true;
      githubFile = githubResult.file;
      githubBranch = githubResult.branch;
    } catch (error) {
      console.error("THE INDEX GitHub sync failed:", error?.message);
      githubWarning = error?.message || "The article could not be synced to GitHub.";
    }

    const { data: existing, error: existingError } = await supabase
      .from("pitnex_tasks")
      .select("id")
      .eq("article_url", articleUrl)
      .limit(1);

    let taskId = existing?.[0]?.id || null;
    let taskCreated = false;
    let taskWarning = null;

    if (existingError) {
      console.error("PITNEX existing-task lookup failed:", existingError);
      taskWarning = "Could not check whether a PITNEX task already exists.";
    } else if (!taskId) {
      const { data: newTask, error: insertError } = await supabase
        .from("pitnex_tasks")
        .insert({
          type: "ARTICLE",
          title: `Read: ${updatedPost.title}`,
          instructions: updatedPost.excerpt || `Read this article on THE INDEX: ${updatedPost.title}`,
          article_url: articleUrl,
          reward_kobo: DEFAULT_REWARD_KOBO,
          max_completions: DEFAULT_MAX_COMPLETIONS,
          starts_at: updatedPost.published_at || new Date().toISOString(),
          is_active: true,
        })
        .select("id")
        .single();

      if (insertError) {
        console.error("PITNEX task insert failed:", insertError);
        taskWarning = "Article published, but the PITNEX task could not be created.";
      } else {
        taskId = newTask.id;
        taskCreated = true;
      }
    }

    return NextResponse.json({
      success: true,
      published: true,
      githubSynced,
      githubFile,
      githubBranch,
      githubWarning,
      taskCreated,
      taskId,
      taskWarning,
      articleUrl,
    });
  } catch (error) {
    console.error("THE INDEX publish error:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Unable to publish article." },
      { status: 500 }
    );
  }
}
