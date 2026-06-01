<?php
/**
 * Plugin Name: Comment Protocol
 * Description: Embeds portable, reputation-weighted comments from Comment Protocol on any post or page.
 * Version: 0.1.0
 * Author: COMMENTZRUS
 * License: MIT
 */

if (!defined('ABSPATH')) {
    exit;
}

define('CP_EMBED_BASE', 'https://commentprotocol.com');
define('CP_DEFAULT_APP_ID', 'topnews');

function cp_embed_script_url() {
    return apply_filters('comment_protocol_embed_base', CP_EMBED_BASE) . '/embed.js';
}

function cp_target_url_for_post($post_id = null) {
    if (!$post_id) {
        $post_id = get_the_ID();
    }
    return get_permalink($post_id);
}

function cp_render_embed($atts = []) {
    $atts = shortcode_atts([
        'target' => '',
        'app_id' => CP_DEFAULT_APP_ID,
        'base'   => CP_EMBED_BASE,
    ], $atts, 'comment_protocol');

    $target = $atts['target'] ?: cp_target_url_for_post();
    if (!$target) {
        return '<!-- Comment Protocol: no target URL -->';
    }

    $app_id = sanitize_text_field($atts['app_id']);
    $base   = esc_url(rtrim($atts['base'], '/'));
    $target_esc = esc_url($target);

    wp_enqueue_script(
        'comment-protocol-embed',
        cp_embed_script_url(),
        [],
        '0.1.0',
        true
    );

    return sprintf(
        '<div class="comment-protocol-embed" data-cp-target="%1$s" data-cp-app="%2$s" data-cp-base="%3$s"></div>' .
        '<script>(function(){var s=document.createElement("script");s.src="%4$s";s.setAttribute("data-target","%1$s");s.setAttribute("data-app-id","%2$s");s.setAttribute("data-base","%3$s");s.async=true;var m=document.currentScript;if(m&&m.parentNode)m.parentNode.insertBefore(s,m);else document.body.appendChild(s);})();</script>',
        esc_attr($target),
        esc_attr($app_id),
        esc_attr($base),
        esc_url(cp_embed_script_url())
    );
}

add_shortcode('comment_protocol', 'cp_render_embed');

function cp_append_embed_to_content($content) {
    if (!is_singular() || !is_main_query()) {
        return $content;
    }
    if (!get_option('comment_protocol_auto_embed', false)) {
        return $content;
    }
    return $content . cp_render_embed();
}

add_filter('the_content', 'cp_append_embed_to_content');

function cp_settings_page() {
    add_options_page(
        'Comment Protocol',
        'Comment Protocol',
        'manage_options',
        'comment-protocol',
        'cp_settings_render'
    );
}

add_action('admin_menu', 'cp_settings_page');

function cp_settings_render() {
    if (isset($_POST['cp_save']) && check_admin_referer('cp_settings')) {
        update_option('comment_protocol_auto_embed', !empty($_POST['auto_embed']));
        update_option('comment_protocol_app_id', sanitize_text_field($_POST['app_id'] ?? CP_DEFAULT_APP_ID));
        echo '<div class="updated"><p>Settings saved.</p></div>';
    }
    $auto = get_option('comment_protocol_auto_embed', false);
    $app_id = get_option('comment_protocol_app_id', CP_DEFAULT_APP_ID);
    ?>
    <div class="wrap">
      <h1>Comment Protocol</h1>
      <p>Replace Disqus-style comments with portable Comment Protocol threads.</p>
      <form method="post">
        <?php wp_nonce_field('cp_settings'); ?>
        <table class="form-table">
          <tr>
            <th>App ID</th>
            <td><input name="app_id" value="<?php echo esc_attr($app_id); ?>" class="regular-text" /></td>
          </tr>
          <tr>
            <th>Auto-embed on posts</th>
            <td><label><input type="checkbox" name="auto_embed" <?php checked($auto); ?> /> Append embed to single posts/pages</label></td>
          </tr>
        </table>
        <p>Shortcode: <code>[comment_protocol]</code> or <code>[comment_protocol target="https://yoursite.com/post"]</code></p>
        <?php submit_button('Save', 'primary', 'cp_save'); ?>
      </form>
    </div>
    <?php
}
